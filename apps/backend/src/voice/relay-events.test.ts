import { createHash } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { buildApp, type BuildAppOptions } from '../app.js';
import { loadConfig } from '../config.js';
import { OWNER_CONTEXT_ALOUD } from '../core/owner-context-aloud.js';
import { createBrowserAgent, createBrowserAgentModule } from '../core/browser-agent.js';
import { coreModule } from '../core/index.js';
import { createHtmlViewModule } from '../core/html-view.js';
import { createPiAuth } from '../auth/pi-credential.js';
import type { ConversationAgentInput } from '../core/chat-agent.js';
import { createDecisionResolver } from '../core/decision-provider.js';
import {
  activeScrollMotion,
  createJevReflexClassifier,
  type ReflexClassifier,
} from '../core/reflex.js';
import { stopSharedScrollForTurn } from '../core/scroll-stop.js';
import type { RequestedStop } from '../core/work-context.js';
import type { FastifyRequest } from 'fastify';
import type { ToolCallStore } from '../core/tool-calls.js';
import type { AppleMapsServer } from '../core/apple-maps-server.js';
import { ToolFailure, type JarvisTool, type RegisteredTool } from '../core/tool-registry.js';
import type { SettingsStore } from '../core/settings.js';
import type { UsageStore } from '../core/usage.js';
import type { WindowsBrowserFrame } from '../core/windows-browser.js';
import {
  WINDOWS_APP_V2_WHOLE_REQUEST_INSTRUCTIONS,
  type ReflexDecisionRequestShape,
} from '../core/windows-app-decision.js';
import { lookupSequentialWindowsAppDecisionOutcome } from '../core/windows-app-decision-adapter.js';
import { windowsOriginForMessage, windowsOwnerRequestForMessage, windowsTurn, type WindowsOriginInput, type WindowsTurnOrigin } from '../core/windows-origin.js';
import { workspaceCommandTool } from '../core/workspace-commands.js';
import type { BackendModule } from '../modules.js';
import {
  voiceControlReadySchema, voiceInputTextReadySchema, voiceInputTextReceiptSchema, voiceInputTextSchemaFor,
  voiceReplyUnavailableSchema, voiceWorkActiveSchema, voiceWorkStopResultSchema, voiceWorkStopSchema,
  type WorkspaceCommand, type WorkspaceSnapshot,
} from '@jarvis/contracts';
import { calendarReadout, type CalendarReadScope } from '../google/calendar-readout.js';
import { PiGatewayError } from '../pi/errors.js';
import type { PiActivationService } from '../pi/activation.js';
import { createPiGateway } from '../pi/gateway.js';
import { createPiRoutes } from '../pi/routes.js';
import { createMemoryPiStore } from '../pi/store.js';
import { createPiTurnRegistry, type PiTurnGrant } from '../pi/turns.js';
import {
  ConversationSubmissionConflictError,
  ConversationSubmissionJoinError,
  ConversationSubmissionReceivedError,
  type ConversationMessage,
  type ConversationStore,
} from '../core/conversation-store.js';
import {
  decideSubmission, decideTypedAnswer, decideUndispatched, decideVoiceJoin, typedAnswerSourceItemId, type SubmissionReceipt,
} from '../core/conversation-submissions.js';
import { saveVoicePress, voicePressContext } from '../core/voice-press.js';
import { createLogger } from '../logging.js';
import { PI_VOICE_TURN_DEADLINE_MS, type PiVoiceAgent } from './pi-voice.js';
import { createVoiceRelayModule, VOICE_SUBPROTOCOL, type VoiceWorkControl, type VoiceWorkControlHost } from './relay.js';
import { VOICE_SETTINGS_STORAGE_KEY } from './settings.js';
import type { VoiceToolIdentity, VoiceToolRequest, VoiceToolSettlement } from './tool-contract.js';
import {
  GPT_REALTIME_DEPLOYMENT,
  MAI_TRANSCRIBE_DEPLOYMENT,
  VOICE_TOOL_ASK_JARVIS,
  VOICE_TOOL_CONTROL_WINDOWS,
  type VoiceConnectionFactory,
} from './realtime-protocol.js';
import { createVirtualClock, settle } from './virtual-clock.testkit.js';

const config = loadConfig({ STATIC_WEB_APP_ORIGIN: 'https://fixture.azurestaticapps.net' });
const cleanups: Array<() => Promise<void>> = [];
let clock = createVirtualClock();
let liveSockets: WebSocket[] = [];

// Lets one test hand the relay a settlement carrying a different identity than the one it issued; unset, the real executor runs untouched.
const executorHook = vi.hoisted(() => ({
  tamper: undefined as undefined | ((settlement: VoiceToolSettlement) => VoiceToolSettlement),
  // Every request the relay handed the executor, as handed over.
  seen: [] as VoiceToolRequest[],
}));
vi.mock('./tool-execution.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./tool-execution.js')>();
  return {
    ...actual,
    createVoiceToolExecutor: (host: Parameters<typeof actual.createVoiceToolExecutor>[0]) => {
      const executor = actual.createVoiceToolExecutor(host);
      return {
        execute: async (run: Parameters<typeof executor.execute>[0]) => {
          executorHook.seen.push(run.request);
          const settlement = await executor.execute(run);
          return executorHook.tamper ? executorHook.tamper(settlement) : settlement;
        },
      };
    },
  };
});

beforeEach(() => {
  clock = createVirtualClock();
  liveSockets = [];
});

afterEach(async () => {
  holdCreates = false;
  executorHook.tamper = undefined;
  executorHook.seen.length = 0;
  await Promise.all(cleanups.splice(0).map(cleanup => cleanup()));
});

let holdCreates = false;

async function until(check: () => boolean, label: string, attempts = 800) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (check()) return;
    await settle(liveSockets);
    if (check()) return;
    if (attempt >= 3) {
      const next = clock.nextDeadline();
      if (next !== undefined) clock.runTo(next);
    }
  }
  throw new Error(`Timed out waiting for ${label}`);
}

// A conversation id is a decimal bigint string in production, and a typed press is stored under it. A readable test label that is
// not one keeps its message ids and gets a stable decimal id of its own for the conversation.
function conversationIdFor(label: string): string {
  if (/^[1-9]\d{0,18}$/.test(label)) return label;
  const digits = BigInt(`0x${createHash('sha256').update(label).digest('hex').slice(0, 12)}`).toString();
  return digits.replace(/^0+/, '') || '1';
}

function storeFor(sessionId: string, writes?: Array<{ id: string; role: string; text: string; model: string | null }>) {
  let seq = 0;
  const conversationId = conversationIdFor(sessionId);
  return {
    createSession: async () => ({
      id: conversationId, channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null,
    }),
    endSession: async () => true,
    addMessage: async (input: {
      sessionId: string;
      role: string;
      text: string;
      model: string | null;
      sourceItemId?: string;
    }) => {
      seq += 1;
      const id = `${sessionId}-${seq}`;
      writes?.push({ id, role: input.role, text: input.text, model: input.model });
      return {
        id,
        sessionId: input.sessionId,
        role: input.role,
        text: input.text,
        model: input.model,
        at: new Date(),
      } as ConversationMessage;
    },
  } as unknown as ConversationStore;
}

type LedgerFault = 'throw' | 'lose_ack' | 'unavailable' | 'target';

/**
 * One in-memory conversation ledger shared by several relay connections, with the receipt rules the SQL store applies to a typed press:
 * one receipt per owner and id, the same words replay it, other words conflict, and one answer per press. `fault` breaks the next press
 * save once: `lose_ack` commits the row and its receipt and then throws, as a dropped connection after the commit would.
 */
function pressLedger() {
  const receipts = new Map<string, SubmissionReceipt & { owner: string }>();
  const messages: Array<{ id: string; sessionId: string; role: string; text: string; sourceItemId?: string }> = [];
  const state: {
    fault?: LedgerFault; gate?: Promise<void>; attempts: number; answers: number;
    /** Marks the store was asked for, and how many it recorded; `markFault: 'throw'` breaks the next one as a lock timeout would. */
    marks: number; recorded: number; markFault?: 'throw';
    markInputs: Array<{ owner: string; sessionId: string; requestMessageId: string }>;
    /** Breaks the next typed answer save once, as a store lock timeout does. */
    answerFault?: 'throw';
  } = { attempts: 0, answers: 0, marks: 0, recorded: 0, markInputs: [] };
  const asMessage = (row: (typeof messages)[number]) => ({ ...row, model: null, at: new Date(0) }) as unknown as ConversationMessage;
  const push = (sessionId: string, role: string, text: string, sourceItemId?: string) => {
    const row = { id: String(messages.length + 1), sessionId, role, text, ...(sourceItemId === undefined ? {} : { sourceItemId }) };
    messages.push(row);
    return row;
  };
  const receiptOfMessage = (owner: string, messageId: string) =>
    [...receipts.values()].find(item => item.owner === owner && item.messageId === messageId);
  const answerFor = (sessionId: string, requestId: string) =>
    messages.find(item => item.role === 'jarvis' && item.sessionId === sessionId && item.sourceItemId === typedAnswerSourceItemId(requestId));
  const addMessage = async (input: Parameters<ConversationStore['addMessage']>[0]) => {
    const submission = input.submission;
    if (!submission) return asMessage(push(input.sessionId, input.role, input.text));
    state.attempts += 1;
    if (state.gate) await state.gate;
    const fault = state.fault;
    delete state.fault;
    if (fault === 'throw') throw new Error('database unreachable');
    if (fault === 'unavailable') return null;
    if (fault === 'target') throw new ConversationSubmissionConflictError('target');
    const key = `${submission.owner}:${submission.id}`;
    const decision = decideSubmission(receipts.get(key), submission.payloadHash, submission.kind === 'voice'
      ? { sessionId: input.sessionId, ...(submission.turnId === undefined ? {} : { joins: submission.turnId }) } : undefined);
    if ('replay' in decision) throw new ConversationSubmissionReceivedError(decision.replay);
    if ('conflict' in decision) throw new ConversationSubmissionConflictError(decision.reason);
    if (submission.kind === 'voice' && submission.turnId) {
      // The store's own rule for a correction: this owner's unanswered press of this conversation, itself no correction.
      const refusal = decideVoiceJoin(receiptOfMessage(submission.owner, submission.turnId), input.sessionId,
        answerFor(input.sessionId, submission.turnId) !== undefined);
      if (refusal) throw new ConversationSubmissionJoinError(refusal);
    }
    const row = push(input.sessionId, input.role, input.text, input.sourceItemId);
    receipts.set(key, { owner: submission.owner, kind: submission.kind, payloadHash: submission.payloadHash,
      sessionId: input.sessionId, messageId: row.id, turnId: submission.turnId ?? row.id });
    if (fault === 'lose_ack') throw new Error('connection lost after the commit');
    return asMessage(row);
  };
  const addTypedAnswer = async (input: Parameters<NonNullable<ConversationStore['addTypedAnswer']>>[0]) => {
    state.answers += 1;
    if (state.answerFault) {
      delete state.answerFault;
      throw new Error('Timeout waiting for the answer lock');
    }
    const refusal = decideTypedAnswer(receiptOfMessage(input.owner, input.requestMessageId), input.sessionId);
    if (refusal) return { status: 'unavailable', reason: refusal } as const;
    const existing = answerFor(input.sessionId, input.requestMessageId);
    if (existing) return { status: 'existing', message: asMessage(existing) } as const;
    return { status: 'stored', message: asMessage(push(input.sessionId, 'jarvis', input.text, typedAnswerSourceItemId(input.requestMessageId))) } as const;
  };
  // The store's own rule: the owner's receipt decides, and only the first mark is `stored`.
  const markPressUndispatched = async (input: { owner: string; sessionId: string; requestMessageId: string }) => {
    state.marks += 1;
    state.markInputs.push(input);
    if (state.markFault) {
      delete state.markFault;
      throw new Error('Timeout waiting for the receipt lock');
    }
    const receipt = receiptOfMessage(input.owner, input.requestMessageId);
    const decision = decideUndispatched(receipt, input.sessionId, answerFor(input.sessionId, input.requestMessageId) !== undefined);
    if (decision === 'no_press' || decision === 'answered') return { status: 'unavailable', reason: decision } as const;
    if (decision === 'already') return { status: 'existing' } as const;
    const entry = [...receipts.entries()].find(([, item]) => item === receipt)!;
    receipts.set(entry[0], { ...receipt!, undispatched: true });
    state.recorded += 1;
    return { status: 'stored' } as const;
  };
  return {
    state,
    messages,
    receiptOf: (owner: string, messageId: string) => receiptOfMessage(owner, messageId),
    /** A different owner or conversation: nothing the earlier press stored is found any more. */
    forget: () => receipts.clear(),
    addTypedAnswer,
    /** The store one relay connection sees; every connection created for the same conversation id shares this ledger. */
    connect: (conversationId: string) => ({
      createSession: async () => ({ id: conversationId, channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null }),
      endSession: async () => true,
      addMessage,
      addTypedAnswer,
      markPressUndispatched,
    }) as unknown as ConversationStore,
  };
}

async function startRelay(store: ConversationStore, piAgent: PiVoiceAgent, logs?: string[], extra: {
  reflexClassifier?: ReflexClassifier;
  toolCallStore?: ToolCallStore;
  usageStore?: UsageStore;
  modules?: BackendModule[];
  piAuth?: BuildAppOptions['piAuth'];
  appleMapsServer?: BuildAppOptions['appleMapsServer'];
  proactiveConversationContext?: BuildAppOptions['proactiveConversationContext'];
  connectTranscription?: VoiceConnectionFactory;
  headers?: Record<string, string>;
  interruptResponse?: boolean;
  holdReady?: boolean;
  metadataEchoVerified?: boolean;
  workControl?: VoiceWorkControlHost;
  typedCorrections?: boolean;
} = {}) {
  const upstream = new WebSocketServer({ port: 0 });
  const upstreamSockets: WebSocket[] = [];
  const upstreamEvents: Record<string, unknown>[] = [];
  const heldUpdates: Record<string, unknown>[] = [];
  // A real provider always sends response.created before response.done; the relay binds an utterance only at response.created.
  const createdResponseIds = new Set<string>();
  let autoAnswered = 0;
  upstream.on('connection', (socket) => {
    upstreamSockets.push(socket);
    liveSockets.push(socket);
    socket.on('message', (data) => {
      const parsed = JSON.parse(data.toString()) as Record<string, unknown>;
      upstreamEvents.push(parsed);
      if (parsed.type === 'response.create' && !holdCreates) {
        // The provider answers every response.create the relay sends; the typed-input tests drive those answers themselves.
        autoAnswered += 1;
        const autoId = `resp_auto_${autoAnswered}`;
        createdResponseIds.add(autoId);
        socket.send(JSON.stringify({ type: 'response.created', response: { id: autoId } }));
        socket.send(JSON.stringify({ type: 'response.done', response: { id: autoId, status: 'completed' } }));
      }
      if (parsed.type === 'session.update') {
        if (extra.holdReady) { heldUpdates.push(parsed); return; }
        socket.send(JSON.stringify({
          type: 'session.updated',
          session: parsed.session,
        }));
      }
    });
    socket.send(JSON.stringify({
      type: 'session.created',
      session: { id: 'rt-session-1', type: 'realtime' },
    }));
  });
  await new Promise<void>(resolve => upstream.once('listening', resolve));
  const upstreamUrl = `ws://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  const maiUpstream = new WebSocketServer({ port: 0 });
  const maiSockets: WebSocket[] = [];
  const maiEvents: Record<string, unknown>[] = [];
  maiUpstream.on('connection', (socket) => {
    maiSockets.push(socket);
    liveSockets.push(socket);
    socket.on('message', (data) => {
      const parsed = JSON.parse(data.toString()) as Record<string, unknown>;
      maiEvents.push(parsed);
      if (parsed.type === 'session.update') {
        socket.send(JSON.stringify({
          type: 'session.updated',
          session: parsed.session,
        }));
      }
    });
    socket.send(JSON.stringify({
      type: 'session.created',
      session: { id: 'mai-session-1', type: 'transcription' },
    }));
  });
  await new Promise<void>(resolve => maiUpstream.once('listening', resolve));
  const maiUpstreamUrl = `ws://127.0.0.1:${(maiUpstream.address() as AddressInfo).port}`;

  const app = buildApp(
    config,
    logs
      ? createLogger({ ...config, logLevel: 'info' }, undefined, new Writable({
        write(chunk: Buffer, _encoding, done) { logs.push(chunk.toString()); done(); },
      }))
      : createLogger({ ...config, logLevel: 'fatal' }, undefined, new Writable({
        write(_chunk: Buffer, _encoding, done) { done(); },
      })),
    {
      auth: async () => ({
        objectId: config.auth.ownerObjectId,
        tenantId: config.auth.tenantId,
        displayName: 'Dan',
      }),
      conversationStore: store,
      piAgent,
      ...(extra.interruptResponse === undefined ? {} : {
        settingsStore: {
          readInternal: async (key: string) => key === VOICE_SETTINGS_STORAGE_KEY
            ? JSON.stringify({
              shared: { interruptResponse: extra.interruptResponse },
              windows: { interruptResponse: extra.interruptResponse },
              iphone: { interruptResponse: extra.interruptResponse },
              updatedAt: '2026-04-15T06:00:00.000Z',
            })
            : undefined,
        } as unknown as SettingsStore,
      }),
      ...(extra.reflexClassifier ? { reflexClassifier: extra.reflexClassifier } : {}),
      ...(extra.toolCallStore ? { toolCallStore: extra.toolCallStore } : {}),
      ...(extra.usageStore ? { usageStore: extra.usageStore } : {}),
      ...(extra.piAuth ? { piAuth: extra.piAuth } : {}),
      ...(extra.appleMapsServer ? { appleMapsServer: extra.appleMapsServer } : {}),
      ...(extra.proactiveConversationContext ? { proactiveConversationContext: extra.proactiveConversationContext } : {}),
      modules: [...(extra.modules ?? []), createVoiceRelayModule({
        getToken: async () => 'token',
        connect: () => new WebSocket(upstreamUrl),
        connectTranscription: extra.connectTranscription ?? (() => new WebSocket(maiUpstreamUrl)),
        drainTimeoutMs: 50,
        clock,
        ...(extra.metadataEchoVerified ? { metadataEchoVerified: true } : {}),
        ...(extra.workControl ? { workControl: extra.workControl } : {}),
        ...(extra.typedCorrections ? { typedCorrections: true } : {}),
      })],
    },
  );
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as AddressInfo).port;
  const browser = new WebSocket(
    `ws://127.0.0.1:${port}/voice`,
    [VOICE_SUBPROTOCOL, 'jarvis.auth.aaa.bbb.ccc'],
    ...(extra.headers ? [{ headers: extra.headers }] : []),
  );
  const received: Record<string, unknown>[] = [];
  liveSockets.push(browser);
  browser.on('message', (data) => {
    received.push(JSON.parse(data.toString()) as Record<string, unknown>);
  });
  cleanups.push(async () => {
    browser.terminate();
    await app.close();
    for (const socket of upstreamSockets) socket.terminate();
    for (const socket of maiSockets) socket.terminate();
    upstream.close();
    maiUpstream.close();
  });
  await until(
    () => extra.holdReady
      ? upstreamSockets.length === 1 && upstreamEvents.some(e => e.type === 'session.update')
      : received.some(event => event.type === 'jarvis.session.ready') &&
        upstreamSockets.length === 1 &&
        (extra.connectTranscription ? true : maiSockets.length === 1 && maiEvents.some(e => e.type === 'session.update')),
    'GPT-Realtime 2.1 + MAI relay readiness',
  );
  const sendUpstream = (event: Record<string, unknown>, options: { unbound?: boolean } = {}) => {
    const response = event.response as { id?: unknown } | undefined;
    const id = typeof response?.id === 'string' ? response.id : undefined;
    if (id && event.type === 'response.created') createdResponseIds.add(id);
    if (id && event.type === 'response.done' && !createdResponseIds.has(id) && options.unbound !== true &&
      (event.response as { status?: unknown }).status !== 'cancelled') {
      createdResponseIds.add(id);
      upstreamSockets[0]!.send(JSON.stringify({ type: 'response.created', response: { id } }));
    }
    upstreamSockets[0]!.send(JSON.stringify(event));
  };
  const sendMai = (event: Record<string, unknown>) => maiSockets[0]!.send(JSON.stringify(event));
  const commitTurn = async (itemId?: string, audio = Buffer.alloc(320, 7).toString('base64')) => {
    const appendsBefore = maiEvents.filter(e => e.type === 'input_audio_buffer.append').length;
    const commitsBefore = maiEvents.filter(e => e.type === 'input_audio_buffer.commit').length;
    browser.send(JSON.stringify({ type: 'jarvis.voice.input_audio.append', audio }));
    await until(
      () => maiEvents.filter(e => e.type === 'input_audio_buffer.append').length > appendsBefore,
      'MAI audio append',
    );
    sendUpstream({
      type: 'input_audio_buffer.committed',
      ...(itemId ? { item_id: itemId } : {}),
    });
    await until(
      () => maiEvents.filter(e => e.type === 'input_audio_buffer.commit').length > commitsBefore,
      'MAI explicit commit',
    );
  };
  return {
    app,
    browser,
    received,
    upstreamEvents,
    releaseReady: () => {
      for (const update of heldUpdates.splice(0)) {
        upstreamSockets[0]!.send(JSON.stringify({ type: 'session.updated', session: update.session }));
      }
    },
    upstreamSockets,
    maiEvents,
    maiSockets,
    broker: app.workspaceCommands,
    owner: config.auth.ownerObjectId,
    sendUpstream,
    sendMai,
    commitTurn,
  };
}

function functionOutputs(events: Record<string, unknown>[]) {
  return events
    .filter((event) => {
      if (event.type !== 'conversation.item.create') return false;
      const item = event.item as Record<string, unknown> | undefined;
      return item?.type === 'function_call_output';
    })
    .map((event) => {
      const item = event.item as { call_id: string; output: string };
      return {
        callId: item.call_id,
        payload: JSON.parse(item.output) as Record<string, unknown>,
      };
    });
}

/** A host that keeps the controls of every call that is registered and has not yet unregistered, as a client or Live would. */
function workHost() {
  const byConversation = new Map<string, { control: VoiceWorkControl; ownerId: string }>();
  const host: VoiceWorkControlHost = {
    register: (sessionId, control, owner) => {
      const entry = { control, ownerId: owner.ownerId };
      byConversation.set(sessionId, entry);
      return () => { if (byConversation.get(sessionId) === entry) byConversation.delete(sessionId); };
    },
  };
  // Tests name a call by its readable store label, which stands for the conversation id the relay registered it under.
  const controls = {
    get: (label: string): VoiceWorkControl | undefined => byConversation.get(conversationIdFor(label))?.control,
    has: (label: string): boolean => byConversation.has(conversationIdFor(label)),
    ownerOf: (label: string): string | undefined => byConversation.get(conversationIdFor(label))?.ownerId,
  };
  return { host, controls };
}

function sessionUpdates(events: Record<string, unknown>[]) {
  return events.filter((event) => event.type === 'session.update') as Array<{
    type: 'session.update';
    session: {
      tools?: Array<{ name: string }>;
      audio?: Record<string, unknown>;
      instructions?: string;
    };
  }>;
}

function completedToolResponse(
  callId: string,
  name: string,
  args: Record<string, unknown>,
  responseId = `resp_${callId}`,
) {
  return {
    type: 'response.done',
    response: {
      id: responseId,
      status: 'completed',
      output: [{
        type: 'function_call',
        call_id: callId,
        name,
        arguments: JSON.stringify(args),
      }],
    },
  };
}

/** One spoken turn whose model answers it by calling ask_jarvis as `call_<id>`. */
const ask = async (relay: Awaited<ReturnType<typeof startRelay>>, id: string, text = 'What is on my agenda today?') => {
  relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: `item_${id}` });
  await relay.commitTurn(`item_${id}`);
  relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: text });
  relay.sendUpstream(completedToolResponse(`call_${id}`, VOICE_TOOL_ASK_JARVIS, { request: text }));
};
const outputOf = (relay: Awaited<ReturnType<typeof startRelay>>, id: string) =>
  functionOutputs(relay.upstreamEvents).find(o => o.callId === `call_${id}`)?.payload;
const creates = (relay: Awaited<ReturnType<typeof startRelay>>) => relay.upstreamEvents.filter(e => e.type === 'response.create');

const stagedDraftText = 'Prepare slides before noon';
/** Dan's phone has a reminder draft on screen that Jarvis has staged and not saved yet, so a spoken "save that" starts a draft save. */
async function stageDraft(relay: Awaited<ReturnType<typeof startRelay>>, key: string) {
  const frameOf = (type: string) => relay.received.find(frame => frame.type === type);
  const commands = ['navigate', 'back', 'select_item', 'open_item', 'fill_draft', 'undo_draft'];
  const deviceInstanceId = `ios-${key}`;
  relay.browser.send(JSON.stringify({
    type: 'jarvis.ui_navigation.capability',
    capability: {
      version: 1, platform: 'ios', deviceInstanceId, supportedRoutes: ['home', 'agenda', 'reminders'],
      supportedCommands: commands, supportedEditableFields: ['priority_text'],
    },
  }));
  await until(() => frameOf('jarvis.ui_navigation.ready') !== undefined, 'ui navigation ready');
  const { sessionId } = frameOf('jarvis.ui_navigation.ready') as { sessionId: string };
  relay.browser.send(JSON.stringify({
    type: 'jarvis.ui_navigation.context',
    context: {
      version: 1, sessionId, deviceInstanceId, sequence: 1, activeRoute: 'reminders', allowedCommands: commands,
      rowRefs: [{ ref: 'rem_101', ordinal: 1, hint: 'Morning review', kind: 'reminder' }], editableFields: ['priority_text'],
      draftState: { field: 'priority_text', targetRef: 'rem_101', revision: 'draft_rev_0001', hasUnsavedEdits: true, canUndo: false, charCount: 12 },
      capturedAt: new Date().toISOString(),
    },
  }));
  await until(() => frameOf('jarvis.ui_navigation.context.ack') !== undefined, 'context ack');
  const staged = relay.app.uiNavigation.dispatchCommand(relay.owner, {
    sessionId, turnId: `${key}-fill`, action: 'fill_draft',
    draft: {
      field: 'priority_text', targetRef: 'rem_101', text: stagedDraftText, mode: 'stage_only',
      preserveUnsavedEdits: true, undoable: true, expectedDraftRevision: 'draft_rev_0001',
    },
  });
  await until(() => frameOf('jarvis.ui_navigation.command') !== undefined, 'fill command');
  relay.browser.send(JSON.stringify({
    type: 'jarvis.ui_navigation.receipt',
    receipt: {
      version: 1, commandId: (frameOf('jarvis.ui_navigation.command') as { command: { commandId: string } }).command.commandId,
      sessionId, deviceInstanceId, outcome: 'applied', draftStatus: 'draft_filled', draftRevision: 'draft_rev_0002', canUndo: true,
      receivedAt: new Date().toISOString(),
    },
  }));
  await staged;
  return sessionId;
}

describe('GPT-Realtime 2.1 authoritative Voice relay', () => {
  it('handles direct conversation, bilingual captions, persistence order, usage recording, and open-turn flush on end without calling PI or Jev', async () => {
    const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
    const piSpy = vi.fn();
    const reflexSpy = vi.fn();
    const usageRecords: Array<Record<string, unknown>> = [];
    const relay = await startRelay(
      storeFor('700', writes),
      { async *stream(input) { piSpy(input); yield 'unused'; } },
      undefined,
      {
        reflexClassifier: { classify: reflexSpy },
        usageStore: {
          recordFoundryUsage: async (input: Record<string, unknown>) => { usageRecords.push(input); },
        } as unknown as UsageStore,
      },
    );

    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    await until(
      () => relay.received.some(e => e.type === 'jarvis.voice.activity' && e.state === 'listening'),
      'listening activity',
    );

    // Direct English turn
    relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_en_1' });
    await relay.commitTurn('item_en_1');
    relay.sendMai({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: 'Hello Jarvis',
    });
    relay.sendUpstream({ type: 'response.created', response: { id: 'resp_en_1' } });
    relay.sendUpstream({
      type: 'response.output_audio.delta',
      response_id: 'resp_en_1',
      delta: Buffer.alloc(64, 5).toString('base64'),
    });
    relay.sendUpstream({
      type: 'response.output_audio_transcript.delta',
      response_id: 'resp_en_1',
      delta: 'Hi Dan, ',
    });
    relay.sendUpstream({
      type: 'response.output_audio_transcript.done',
      response_id: 'resp_en_1',
      transcript: 'Hi Dan, ready when you are.',
    });
    relay.sendUpstream({
      type: 'response.done',
      response: {
        id: 'resp_en_1',
        status: 'completed',
        usage: { input_tokens: 140, output_tokens: 45 },
      },
    });
    await until(() => writes.length === 2, 'direct English turn persisted');

    // Direct Danish turn across the same session without restart
    relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_da_1' });
    await relay.commitTurn('item_da_1');
    relay.sendMai({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: 'Kan du høre mig på dansk?',
    });
    relay.sendUpstream({ type: 'response.created', response: { id: 'resp_da_1' } });
    relay.sendUpstream({
      type: 'response.output_audio.delta',
      response_id: 'resp_da_1',
      delta: Buffer.alloc(64, 7).toString('base64'),
    });
    relay.sendUpstream({
      type: 'response.output_audio_transcript.done',
      response_id: 'resp_da_1',
      transcript: 'Ja, jeg hører dig tydeligt.',
    });
    relay.sendUpstream({
      type: 'response.done',
      response: { id: 'resp_da_1', status: 'completed', usage: { input_tokens: 160, output_tokens: 52 } },
    });
    await until(() => writes.length === 4, 'direct Danish turn persisted');

    // Open owner transcript delta when session ends gets flushed cleanly
    relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_open_1' });
    relay.sendMai({
      type: 'conversation.item.input_audio_transcription.delta',
      delta: 'Check the build',
    });
    await settle(liveSockets);
    relay.browser.send(JSON.stringify({ type: 'jarvis.session.end' }));
    await until(() => relay.received.some(e => e.type === 'jarvis.session.ended'), 'session ended');

    expect(writes.map(w => `${w.role}:${w.text}:${w.model}`)).toEqual([
      'dan:Hello Jarvis:null',
      `jarvis:Hi Dan, ready when you are.:${GPT_REALTIME_DEPLOYMENT}`,
      'dan:Kan du høre mig på dansk?:null',
      `jarvis:Ja, jeg hører dig tydeligt.:${GPT_REALTIME_DEPLOYMENT}`,
      'dan:Check the build:null',
    ]);
    expect(piSpy).not.toHaveBeenCalled();
    expect(reflexSpy).not.toHaveBeenCalled();
    expect(usageRecords).toEqual([
      expect.objectContaining({ role: 'voice', model: GPT_REALTIME_DEPLOYMENT, inputTokens: 140, outputTokens: 45 }),
      expect.objectContaining({ role: 'voice', model: GPT_REALTIME_DEPLOYMENT, inputTokens: 160, outputTokens: 52 }),
    ]);
  });

  it('handles barge-in on speech_started, ignores partial function deltas, dedupes completed calls, and aborts superseded PI work on barge-in', async () => {
    const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
    const piInputs: Array<{ input: ConversationAgentInput; signal?: AbortSignal }> = [];
    const reflexSpy = vi.fn();
    let releasePi!: () => void;
    const piGate = new Promise<void>(resolve => { releasePi = resolve; });

    const relay = await startRelay(
      storeFor('701', writes),
      {
        async *stream(input, _instructions, signal) {
          piInputs.push({ input, signal });
          input.onToolActivity?.({ id: 'gw-cal-1', state: 'started' });
          await piGate;
          input.onToolActivity?.({ id: 'gw-cal-1', state: 'finished' });
          yield 'You have Design Review at 14:00.';
        },
      },
      undefined,
      { reflexClassifier: { classify: reflexSpy } },
    );

    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));

    // Active audio response gets cancelled on speech_started (real barge-in), and response_cancel_not_active does not disconnect
    relay.sendUpstream({ type: 'response.created', response: { id: 'resp_barge_1' } });
    relay.sendUpstream({
      type: 'response.output_audio.delta',
      response_id: 'resp_barge_1',
      delta: Buffer.alloc(64, 9).toString('base64'),
    });
    await until(
      () => relay.received.some(e => e.type === 'jarvis.voice.activity' && e.state === 'speaking'),
      'speaking state before barge-in',
    );
    relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_barge_1' });
    await until(
      () => relay.received.some(e => e.type === 'jarvis.voice.response.cancelled') &&
        relay.upstreamEvents.some(e => e.type === 'response.cancel'),
      'barge-in cancellation',
    );
    relay.sendUpstream({
      type: 'error',
      error: { type: 'invalid_request_error', code: 'response_cancel_not_active', message: 'No active response' },
    });
    await settle(liveSockets);
    expect(relay.browser.readyState).toBe(WebSocket.OPEN);

    // Partial function call deltas and intermediate done events NEVER trigger PI or Jev before response.done
    relay.sendUpstream({
      type: 'response.function_call_arguments.delta',
      call_id: 'call_agenda_1',
      name: VOICE_TOOL_ASK_JARVIS,
      delta: '{"request":"What is on my ',
    });
    await relay.commitTurn('item_barge_1');
    relay.sendMai({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: 'What is on my agenda today?',
    });
    relay.sendUpstream({
      type: 'response.function_call_arguments.done',
      call_id: 'call_agenda_1',
      name: VOICE_TOOL_ASK_JARVIS,
      arguments: JSON.stringify({ request: 'What is on my agenda today?' }),
    });
    relay.sendUpstream({
      type: 'response.output_item.done',
      item: {
        type: 'function_call',
        call_id: 'call_agenda_1',
        name: VOICE_TOOL_ASK_JARVIS,
        arguments: JSON.stringify({ request: 'What is on my agenda today?' }),
      },
    });
    await settle(liveSockets);
    expect(piInputs).toHaveLength(0);
    expect(reflexSpy).not.toHaveBeenCalled();

    // Cancelled response.done NEVER executes tool calls
    relay.sendUpstream({
      type: 'response.done',
      response: {
        id: 'resp_cancelled_1',
        status: 'cancelled',
        output: [{
          type: 'function_call',
          call_id: 'call_cancelled_1',
          name: VOICE_TOOL_ASK_JARVIS,
          arguments: JSON.stringify({ request: 'Should never run' }),
        }],
      },
    });
    await settle(liveSockets);
    expect(piInputs).toHaveLength(0);

    // Completed response.done triggers PI ONCE (duplicate replay ignored)
    const completedAgenda = completedToolResponse('call_agenda_1', VOICE_TOOL_ASK_JARVIS, { request: 'What is on my agenda today?' }, 'resp_tool_1');
    relay.sendUpstream(completedAgenda);
    relay.sendUpstream(completedAgenda);
    await until(() => piInputs.length === 1, 'ask_jarvis PI turn started');
    await until(
      () => relay.received.some(e => e.type === 'jarvis.voice.tool.started' && typeof e.toolCallId === 'string'),
      'tool started indicator',
    );
    const startedToolCallId = relay.received.find(e => e.type === 'jarvis.voice.tool.started')?.toolCallId;

    // Continuous input audio without barge-in keeps thinking state
    relay.browser.send(JSON.stringify({ type: 'jarvis.voice.input_audio.append', audio: 'AAE=' }));
    await settle(liveSockets);
    const activities = relay.received.filter(e => e.type === 'jarvis.voice.activity');
    expect(activities.at(-1)?.state).toBe('thinking');
    expect(piInputs[0]!.signal?.aborted).toBe(false);

    releasePi();
    await until(() => functionOutputs(relay.upstreamEvents).length === 1, 'ask_jarvis function output');
    expect(piInputs).toHaveLength(1);
    expect(reflexSpy).not.toHaveBeenCalled();
    expect(functionOutputs(relay.upstreamEvents)[0]).toEqual({
      callId: 'call_agenda_1',
      payload: {
        ok: true,
        outcome: 'ok',
        answer: 'You have Design Review at 14:00.',
      },
    });
    expect(relay.received.some(e => e.type === 'jarvis.voice.tool.finished' && e.toolCallId === startedToolCallId)).toBe(true);
    expect(relay.upstreamEvents.some(e => e.type === 'response.create')).toBe(true);
  });

  it.each([
    ['a visual alone', true, '', false],
    ['a visual with extra context', true, 'You have a clash at three.', true],
    ['an ordinary answer', false, 'You have Design Review at 14:00.', true],
  ])('resumes speech only when there is something to say: %s', async (_name, visual, reply, resumes) => {
    const relay = await startRelay(storeFor('3050'), {
      async *stream(input) { if (visual) input.onVisualAnswer?.(); yield reply; },
    });
    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_visual' });
    await relay.commitTurn('item_visual');
    relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Show my agenda' });
    relay.sendUpstream(completedToolResponse('call_visual', VOICE_TOOL_ASK_JARVIS, { request: 'Show my agenda' }, 'resp_visual'));
    await until(() => functionOutputs(relay.upstreamEvents).length === 1, 'function output');
    await settle(liveSockets);
    const payload = functionOutputs(relay.upstreamEvents)[0]!.payload as Record<string, unknown>;
    if (visual && !reply) expect(payload).toEqual({ ok: true, outcome: 'ok', visual: 'shown' });
    else expect(payload).toMatchObject({ ok: true, outcome: 'ok', answer: reply });
    expect(relay.upstreamEvents.some(e => e.type === 'response.create')).toBe(resumes);
  });

  it('keeps a started ask_jarvis lookup running when Dan speaks again, stops it only by name, and handles PI failure without switching engines or calling Decision', async () => {
    const piInputs: Array<{ input: ConversationAgentInput; signal?: AbortSignal }> = [];
    const reflexSpy = vi.fn();
    const work = workHost();
    let callCount = 0;
    const relay = await startRelay(
      storeFor('702'),
      {
        async *stream(input, _instructions, signal) {
          callCount += 1;
          piInputs.push({ input, signal });
          if (callCount === 1) {
            await new Promise<void>((_, reject) => {
              signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
            });
            yield 'First slow answer';
            return;
          }
          if (callCount === 2) {
            yield 'Second answer';
            return;
          }
          throw new Error('PI backend unavailable');
        },
      },
      undefined,
      { reflexClassifier: { classify: reflexSpy }, workControl: work.host },
    );

    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));

    // Call 1 starts and blocks; Dan speaking over Jarvis cuts audio, not the lookup
    relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_sup_1' });
    await relay.commitTurn('item_sup_1');
    relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'First question' });
    relay.sendUpstream(completedToolResponse('call_first', VOICE_TOOL_ASK_JARVIS, { request: 'First question' }, 'resp_first'));
    await until(() => piInputs.length === 1, 'first PI call started');

    relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_sup_2' });
    await settle(liveSockets);
    expect(piInputs[0]!.signal?.aborted).toBe(false);
    expect(functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_first')).toBe(false);
    expect(work.controls.get('702')?.activeWork()).toEqual([
      { callId: 'call_first', responseId: 'resp_first', delegationId: 'call_first' },
    ]);
    expect(relay.upstreamEvents.filter(e => e.type === 'response.create')).toHaveLength(0);

    // Call 2 runs cleanly on the new turn while call 1 is still working; the newer lookup does not end the older one
    await relay.commitTurn('item_sup_2');
    relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Second question' });
    relay.sendUpstream(completedToolResponse('call_second', VOICE_TOOL_ASK_JARVIS, { request: 'Second question' }));
    await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_second'), 'second PI call output');
    expect(functionOutputs(relay.upstreamEvents).find(o => o.callId === 'call_second')?.payload).toEqual({
      ok: true,
      outcome: 'ok',
      answer: 'Second answer',
    });
    expect(piInputs[0]!.signal?.aborted).toBe(false);

    // Naming the first call stops it and settles it once, with the effect reported as uncertain
    expect(work.controls.get('702')?.stopWork({ callId: 'call_first' })).toBe(1);
    await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_first'), 'first PI call stop settlement');
    expect(piInputs[0]!.signal?.aborted).toBe(true);
    expect(functionOutputs(relay.upstreamEvents).filter(o => o.callId === 'call_first')).toHaveLength(1);
    expect(functionOutputs(relay.upstreamEvents).find(o => o.callId === 'call_first')?.payload).toMatchObject({
      ok: false,
      status: 'interrupted_after_dispatch',
      interrupted: true,
      uncertainEffect: true,
    });
    expect(work.controls.get('702')?.stopWork({ callId: 'call_first' })).toBe(0);

    // Call 3 fails inside PI -> structured failure returned to GPT-Realtime 2.1, zero Decision calls, session stays open
    relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_sup_3' });
    await relay.commitTurn('item_sup_3');
    relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Failing question' });
    relay.sendUpstream(completedToolResponse('call_fail', VOICE_TOOL_ASK_JARVIS, { request: 'Failing question' }));
    await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_fail'), 'failed PI output');
    expect(functionOutputs(relay.upstreamEvents).find(o => o.callId === 'call_fail')?.payload).toMatchObject({
      ok: false,
      outcome: 'failed',
    });
    expect(reflexSpy).not.toHaveBeenCalled();
    expect(relay.browser.readyState).toBe(WebSocket.OPEN);
  });

  it('keeps an earlier lookup running when a second utterance arrives in the same interruption epoch: each call is answered once, under its own call id', async () => {
    // Interrupting the reply is off, so the second utterance arrives in the same barge-in epoch as the first. A newer utterance
    // does not end an earlier lookup (only a stop, a revocation or the session ending does), and neither answer replaces the other.
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const piTexts: string[] = [];
    let firstFinished = false;
    const relay = await startRelay(storeFor('7021'), {
      async *stream(input) {
        piTexts.push(input.text);
        if (piTexts.length === 1) {
          try {
            await firstGate;
            yield 'Late first answer';
          } finally {
            firstFinished = true;
          }
          return;
        }
        yield 'Second answer';
      },
    }, undefined, { interruptResponse: false });

    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_same_1' });
    await relay.commitTurn('item_same_1');
    relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'First question' });
    relay.sendUpstream(completedToolResponse('call_first', VOICE_TOOL_ASK_JARVIS, { request: 'First question' }, 'resp_first'));
    await until(() => piTexts.length === 1, 'first PI turn started');

    relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_same_2' });
    await relay.commitTurn('item_same_2');
    relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Second question' });
    relay.sendUpstream(completedToolResponse('call_second', VOICE_TOOL_ASK_JARVIS, { request: 'Second question' }, 'resp_second'));
    await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_second'), 'second PI output');
    await until(() => relay.upstreamEvents.some(e => e.type === 'response.create'), 'resume of the second batch');

    releaseFirst();
    await until(() => firstFinished, 'first PI stream unwound');
    await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_first'), 'first PI output');
    await settle(liveSockets);

    const outputs = functionOutputs(relay.upstreamEvents);
    expect(outputs).toHaveLength(2);
    expect(outputs.find(o => o.callId === 'call_first')?.payload).toEqual({ ok: true, outcome: 'ok', answer: 'Late first answer' });
    expect(outputs.find(o => o.callId === 'call_second')?.payload).toEqual({ ok: true, outcome: 'ok', answer: 'Second answer' });
    expect(piTexts).toEqual(['First question', 'Second question']);
  });

  it.each([
    ['another call id', (identity: VoiceToolIdentity) => ({ ...identity, callId: 'call_other' })],
    ['another response id', (identity: VoiceToolIdentity) => ({ ...identity, responseId: 'resp_other' })],
    ['a delegation id it was never issued', (identity: VoiceToolIdentity) => ({ ...identity, delegationId: 'item_delegation_999' })],
    ['no response id', (identity: VoiceToolIdentity) => ({ callId: identity.callId })],
  ])('never hands a slot a result carrying %s: it fails under its own call id and resumes once', async (_label, tamper) => {
    executorHook.tamper = (settlement) => settlement.kind === 'output'
      ? { ...settlement, identity: tamper(settlement.identity) }
      : settlement;
    const relay = await startRelay(storeFor('7022'), {
      async *stream() { yield 'Foreign answer'; },
    });

    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_ident_1' });
    await relay.commitTurn('item_ident_1');
    relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Check my agenda' });
    relay.sendUpstream(completedToolResponse('call_mine', VOICE_TOOL_ASK_JARVIS, { request: 'Check my agenda' }, 'resp_mine'));
    await until(() => functionOutputs(relay.upstreamEvents).length > 0, 'failure output');
    await until(() => relay.upstreamEvents.some(e => e.type === 'response.create'), 'single resume');
    await settle(liveSockets);

    expect(functionOutputs(relay.upstreamEvents)).toEqual([{
      callId: 'call_mine',
      payload: { ok: false, error: 'That request could not be completed right now.' },
    }]);
    expect(JSON.stringify(relay.upstreamEvents)).not.toContain('Foreign answer');
    expect(relay.upstreamEvents.filter(e => e.type === 'response.create')).toHaveLength(1);
  });

  it('rejects an unknown response.done without consuming the next utterance and never re-runs PI for a resumed response with a new call ID (R4)', async () => {
    holdCreates = true;
    const piInputs: ConversationAgentInput[] = [];
    const relay = await startRelay(storeFor('704'), {
      async *stream(input) {
        piInputs.push(input);
        yield 'Agenda answer';
      },
    });

    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_r4_1' });
    await relay.commitTurn('item_r4_1');
    relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'What is on my agenda?' });

    // The provider never created this response, so it has no immutable binding and must not take Dan's utterance.
    relay.sendUpstream(
      completedToolResponse('call_unbound', VOICE_TOOL_ASK_JARVIS, { request: 'Injected unbound request' }, 'resp_unbound'),
      { unbound: true },
    );
    await settle(liveSockets);
    expect(piInputs).toHaveLength(0);
    expect(functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_unbound')).toBe(false);

    // The genuine response still receives the untouched utterance.
    relay.sendUpstream(completedToolResponse('call_real', VOICE_TOOL_ASK_JARVIS, { request: 'What is on my agenda?' }, 'resp_real'));
    await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_real'), 'real PI output');
    expect(piInputs).toHaveLength(1);
    expect(piInputs[0]!.text).toBe('What is on my agenda?');

    // The resumed response is bound to the same owner turn; a new call ID must not run PI a second time.
    await until(() => relay.upstreamEvents.some(e => e.type === 'response.create'), 'tool resume response.create');
    relay.sendUpstream({ type: 'response.created', response: { id: 'resp_resume' } });
    relay.sendUpstream(completedToolResponse('call_again', VOICE_TOOL_ASK_JARVIS, { request: 'What is on my agenda?' }, 'resp_resume'));
    await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_again'), 'duplicate PI refusal');
    expect(functionOutputs(relay.upstreamEvents).find(o => o.callId === 'call_again')?.payload).toMatchObject({
      ok: false,
      status: 'already_executed',
      doNotRetry: true,
    });
    expect(piInputs).toHaveLength(1);
  });

  it('reaches the Windows app once per spoken utterance when a resumed response brings a new or repeated call ID, and still runs a later identical utterance (#2611 R4)', async () => {
    holdCreates = true;
    let classifications = 0;
    const relay = await startRelay(
      storeFor('72059'),
      { async *stream() { yield 'PI answered.'; } },
      [],
      {
        reflexClassifier: {
          classify: async (_text, targets) => {
            classifications += 1;
            return { addressed: true, intent: 'action', confidence: 0.95, needsConfirmation: false, wholeRequest: true,
              target: targets.find(({ choice }) => choice === 'open_web_youtube') ?? null };
          },
        },
        toolCallStore: { record: async () => undefined } as unknown as ToolCallStore,
        modules: [createBrowserAgentModule(createBrowserAgent(
          { decide: async () => ({ operation: 'scroll_down', targetIndex: 0, confidence: 0.95, completesGoal: true }) },
          { generateText: async () => null, verifyCompletion: async () => ({ status: 'not_complete' as const }) },
        )), { id: 'workspace-test', tools: [workspaceCommandTool], registerRoutes: async () => {} }],
      },
    );
    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    const lease = crypto.randomUUID();
    const tabId = 'web-' + crypto.randomUUID();
    const grant = crypto.randomUUID();
    const connection = relay.broker.connect(relay.owner, (event, data) => {
      if (event === 'workspace-command' && 'command' in data) {
        setImmediate(() => relay.broker.acknowledge(relay.owner, connection.sessionId, data.command.commandId, true));
      }
      return true;
    }, false, lease);
    relay.broker.updateSnapshot(relay.owner, connection.sessionId, {
      device: { kind: 'desktop' }, windows: [{ viewId: tabId, title: 'Start' }], contextPanelOpen: false,
    }, lease);
    const frames: WindowsBrowserFrame[] = [];
    relay.broker.windowsBrowser.connect(relay.owner, connection.sessionId, (frame) => {
      if (frame.kind === 'cancel') return true;
      frames.push(frame);
      setImmediate(() => relay.broker.windowsBrowser.receipt(
        relay.owner, connection.sessionId, frame.id, frame.tabId, true,
        frame.kind === 'open'
          ? { tabId: frame.tabId }
          : { tabId: frame.tabId, snapshotId: crypto.randomUUID(), title: 'Page', url: 'https://www.youtube.com/', supportsContinuousScroll: true, elements: [{ index: 0, role: 'scroll area', name: 'Page', value: 'more below' }, { index: 1, role: 'link', name: 'Home', value: '' }] },
      ));
      return true;
    });
    relay.browser.send(JSON.stringify({
      type: 'jarvis.voice.input_audio.append',
      audio: 'AAE=',
      windowsOrigin: { sessionId: connection.sessionId, surface: 'browser', tabId },
      windowsTabGrant: grant,
    }));
    await until(() => relay.upstreamEvents.some(e => e.type === 'input_audio_buffer.append'), 'first audio forwarded');
    const output = (callId: string) => functionOutputs(relay.upstreamEvents).find(o => o.callId === callId)?.payload;
    const call = (callId: string, responseId: string) =>
      relay.sendUpstream(completedToolResponse(callId, VOICE_TOOL_CONTROL_WINDOWS, { request: 'Open YouTube' }, responseId));

    relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_r4w_1' });
    await relay.commitTurn('item_r4w_1');
    relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Open YouTube' });

    // The first response runs the Windows request once.
    call('call_w_1', 'resp_w_1');
    await until(() => output('call_w_1') !== undefined, 'first Windows output');
    expect(output('call_w_1')).toMatchObject({ ok: true, status: 'completed' });
    const framesAfterFirst = frames.length;

    // Resumed after completion, with a new and with a repeated call ID: honest receipt, no second dispatch.
    call('call_w_3', 'resp_w_3');
    await until(() => output('call_w_3') !== undefined, 'resumed duplicate refusal');
    expect(output('call_w_3')).toMatchObject({ ok: false, status: 'already_executed', doNotRetry: true, earlierStatus: 'completed' });
    expect(output('call_w_3')).not.toHaveProperty('outcomeUnknown');
    call('call_w_1', 'resp_w_4');
    await settle(liveSockets);
    expect(classifications).toBe(1);
    expect(frames).toHaveLength(framesAfterFirst);

    // A separate, later utterance with the same words is a new request and runs.
    relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_r4w_2' });
    await relay.commitTurn('item_r4w_2');
    relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Open YouTube' });
    call('call_w_5', 'resp_w_5');
    await until(() => output('call_w_5') !== undefined, 'second utterance output');
    expect(output('call_w_5')).toMatchObject({ ok: true, status: 'completed' });
    expect(classifications).toBe(2);
  }, 30_000);

  it('aborts an in-flight ask_jarvis PI turn and closes open tool indicators when Dan ends the session', async () => {
    let observedSignal: AbortSignal | undefined;
    const relay = await startRelay(
      storeFor('703'),
      {
        async *stream(input, _instructions, signal) {
          observedSignal = signal;
          input.onToolActivity?.({ id: 'gw-mail-1', state: 'started' });
          await new Promise<void>((_, reject) => {
            signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
          });
          yield '';
        },
      },
    );

    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_abort_end' });
    await relay.commitTurn('item_abort_end');
    relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Search my inbox' });
    relay.sendUpstream(completedToolResponse('call_abort_end', VOICE_TOOL_ASK_JARVIS, { request: 'Search my inbox' }));
    await until(
      () => relay.received.some(e => e.type === 'jarvis.voice.tool.started' && typeof e.toolCallId === 'string'),
      'mail_search started',
    );
    const toolCallId = relay.received.find(e => e.type === 'jarvis.voice.tool.started')?.toolCallId;

    relay.browser.send(JSON.stringify({ type: 'jarvis.session.end' }));
    await until(() => relay.received.some(e => e.type === 'jarvis.session.ended'), 'session ended');
    expect(observedSignal?.aborted).toBe(true);
    expect(relay.received.some(e => e.type === 'jarvis.voice.tool.finished' && e.toolCallId === toolCallId)).toBe(true);
  });

  it('logs upstream error code and activity trail without leaking transcript text', async () => {
    const logs: string[] = [];
    const relay = await startRelay(storeFor('704'), {
      async *stream() { yield 'unused'; },
    }, logs);

    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    await until(() => relay.received.some(e => e.type === 'jarvis.voice.activity'), 'listening activity');

    relay.sendUpstream({ type: 'response.created', response: { id: 'resp_priv_1' } });
    relay.sendUpstream({
      type: 'response.output_audio.delta',
      response_id: 'resp_priv_1',
      delta: Buffer.alloc(64, 5).toString('base64'),
    });
    relay.sendUpstream({
      type: 'response.output_audio_transcript.delta',
      response_id: 'resp_priv_1',
      delta: 'Private reply words',
    });
    await until(
      () => relay.received.some(e => e.type === 'jarvis.voice.activity' && e.state === 'speaking'),
      'speaking activity',
    );

    relay.sendUpstream({
      type: 'error',
      error: {
        type: 'server_error',
        code: 'rate_limit_exceeded',
        param: 'session.audio[0]',
        message: 'Private reply words could not be spoken',
      },
    });
    await until(() => logs.some(line => line.includes('voice.upstream_event_error')), 'upstream error log');

    const records = logs.flatMap(c => c.split('\n').filter(Boolean)).map(line => JSON.parse(line) as Record<string, unknown>);
    expect(records.find(record => record.msg === 'voice.upstream_event_error')).toMatchObject({
      failure: 'provider_error',
      errorType: 'server_error',
      errorCode: 'rate_limit_exceeded',
      param: 'session.audio[0]',
    });
    const published = records.filter(record => record.msg === 'voice.activity_published');
    expect(published.map(record => `${record.state}:${record.reason}`)).toEqual(expect.arrayContaining([
      'listening:microphone_active',
      'speaking:output_audio',
    ]));
    expect(logs.join('')).not.toContain('Private');
  });

  describe('Windows control exposure, context handshake, grants, and one-shot Jev validation (#2553 / #2563)', () => {
    it('exposes only ask_jarvis on non-Windows sessions, denies control_windows fail-closed, and adds control_windows only after authenticated first-audio Windows binding', async () => {
      const reflexSpy = vi.fn();
      const piSpy = vi.fn();
      const relay = await startRelay(
        storeFor('710'),
        { async *stream(input) { piSpy(input); yield 'unused'; } },
        undefined,
        { reflexClassifier: { classify: reflexSpy } },
      );

      // Initial session.update before Windows binding exposes ONLY ask_jarvis (no desktop access to phone/iPhone)
      const initialTools = sessionUpdates(relay.upstreamEvents)[0]?.session.tools?.map(t => t.name) ?? [];
      expect(initialTools).toEqual([VOICE_TOOL_ASK_JARVIS]);

      // Uncorrelated tool call without owner turn fails closed cleanly
      relay.sendUpstream(completedToolResponse('call_uncorr_win', VOICE_TOOL_CONTROL_WINDOWS, { request: 'Open Notes' }));
      await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_uncorr_win'), 'uncorrelated denial');
      expect(functionOutputs(relay.upstreamEvents).find(o => o.callId === 'call_uncorr_win')?.payload).toMatchObject({
        ok: false,
        status: 'uncorrelated_turn',
      });

      // Even with a correlated owner turn, control_windows on an unbound session fails closed with 0 Jev/PI calls
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_unbound_win' });
      await relay.commitTurn('item_unbound_win');
      relay.sendMai({
        type: 'conversation.item.input_audio_transcription.completed',
        transcript: 'Open Notes',
      });
      relay.sendUpstream(completedToolResponse('call_unbound_win', VOICE_TOOL_CONTROL_WINDOWS, { request: 'Open Notes' }));
      await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_unbound_win'), 'unbound denial');
      expect(functionOutputs(relay.upstreamEvents).find(o => o.callId === 'call_unbound_win')?.payload).toMatchObject({
        ok: false,
        status: 'unavailable',
      });
      expect(reflexSpy).not.toHaveBeenCalled();
      expect(piSpy).not.toHaveBeenCalled();

      // Authenticated Windows first-audio binding on a Windows desktop session updates session.update to expose control_windows without forwarding origin/grant
      const winRelay = await startRelay(
        storeFor('720-win'),
        { async *stream(input) { piSpy(input); yield 'unused'; } },
        undefined,
        { reflexClassifier: { classify: reflexSpy } },
      );
      const lease = crypto.randomUUID();
      const tabId = `web-${crypto.randomUUID()}`;
      const grant = crypto.randomUUID();
      const connection = winRelay.broker.connect(winRelay.owner, () => true, false, lease);
      winRelay.broker.updateSnapshot(winRelay.owner, connection.sessionId, {
        device: { kind: 'desktop' },
        windows: [{ viewId: tabId, title: 'Docs', state: 'open' }],
        contextPanelOpen: false,
      }, lease);

      // The same app is Dan's PC, so the Windows tool also says it can open and close apps.
      const desktopPc = winRelay.app.workspaceCommands.desktopPc;
      desktopPc.connect(winRelay.owner, connection.sessionId, () => true, lease);
      desktopPc.updateStatus(winRelay.owner, connection.sessionId, { controlPaused: false, wakeWord: false, capabilities: ['apps'] });

      const updatesBefore = sessionUpdates(winRelay.upstreamEvents).length;
      winRelay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      winRelay.browser.send(JSON.stringify({
        type: 'jarvis.voice.input_audio.append',
        audio: 'AAE=',
        windowsOrigin: { sessionId: connection.sessionId, surface: 'browser', tabId },
        windowsTabGrant: grant,
      }));
      await until(() => sessionUpdates(winRelay.upstreamEvents).length > updatesBefore, 'post-binding session.update');
      const bound = sessionUpdates(winRelay.upstreamEvents).at(-1)!.session;
      expect(bound.tools?.map(t => t.name)).toEqual([VOICE_TOOL_ASK_JARVIS, VOICE_TOOL_CONTROL_WINDOWS]);
      expect(bound.instructions).toContain('opening or closing an installed app on this PC');
      expect(JSON.stringify(bound.tools)).toContain('open or close an installed app on this PC, such as Spotify');
      expect(sessionUpdates(winRelay.upstreamEvents)[0]!.session.instructions).not.toContain('installed app on this PC');
      expect(JSON.stringify(winRelay.upstreamEvents)).not.toContain(grant);
      expect(JSON.stringify(winRelay.upstreamEvents)).not.toContain(connection.sessionId);
    });

    it.each(['bound', 'stop', 'stale', 'unavailable', 'late dismissal'])('Home Voice validates before the first PI turn and uses the MAI final (%s)', async status => {
      const inputs: ConversationAgentInput[] = [];
      const logs: string[] = [];
      const warm = vi.fn(async () => {});
      let stopped = false;
      const relay = await startRelay(storeFor('721'), { warm, async *stream(input, _instructions, signal) {
        if (status === 'stop') {
          await input.homeBriefing!.resolve(AbortSignal.timeout(1000));
          await new Promise<void>(resolve => signal.addEventListener('abort', () => { stopped = true; resolve(); }, { once: true }));
          return;
        }
        if (input.homeBriefing) expect(await input.homeBriefing.resolve(AbortSignal.timeout(1000))).toEqual(item);
        inputs.push(input);
        yield 'Done.';
      } }, logs, { headers: { 'x-jarvis-voice-scope': 'windows', 'x-jarvis-home-briefing': '1' } });
      expect(relay.received.find(e => e.type === 'jarvis.session.ready')).toMatchObject({ homeBriefingVersion: 1 });
      const homeBriefingRef = { id: 'syntheticPrivateBriefing', revision: 'r1' };
      const item = { headline: 'Private trail', body: 'It opens tomorrow.' };
      let reads = 0;
      relay.app.homeBriefing = { resolve: async ref => {
        expect(ref).toEqual(homeBriefingRef);
        reads++;
        if (reads > 1 && status === 'unavailable') throw new Error('offline');
        if (reads > 2 && status === 'late dismissal') return 'stale';
        return reads > 1 && status === 'stale' ? 'stale' : item;
      } };
      const lease = crypto.randomUUID();
      const connection = relay.broker.connect(relay.owner, () => true, false, lease);
      relay.broker.updateSnapshot(relay.owner, connection.sessionId, { device: { kind: 'desktop' }, windows: [], contextPanelOpen: true }, lease);
      const windowsOrigin = { sessionId: connection.sessionId, surface: 'desktop' };
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      relay.browser.send(JSON.stringify({ type: 'jarvis.voice.input_audio.append', audio: 'AAE=', windowsOrigin, homeBriefingRef }));
      const received = (value: string) => relay.received.some(e => e.type === 'jarvis.voice.home_briefing' && e.status === value);
      await until(() => received('bound'), 'first audio');
      const ask = async (id: string) => {
        relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_' + id });
        await relay.commitTurn('item_' + id);
        relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Tell me more ' + id });
        relay.sendUpstream(completedToolResponse(id, VOICE_TOOL_ASK_JARVIS, { request: 'Paraphrase' }));
      };
      await ask('first');
      if (status === 'stop') {
        const ids = { callId: 'first', responseId: 'resp_first' };
        await until(() => relay.received.some(e => e.type === 'jarvis.voice.work.active'), 'Home work');
        const results = () => relay.received.filter(e => e.type === 'jarvis.voice.work.stop.result');
        relay.browser.send(JSON.stringify({ type: 'jarvis.voice.work.stop', ...ids, responseId: 'resp_wrong' }));
        await until(() => results().length === 1, 'stale Stop');
        expect(results()[0]?.status).toBe('not_running');
        expect(stopped).toBe(false);
        relay.browser.send(JSON.stringify({ type: 'jarvis.voice.work.stop', ...ids }));
        await until(() => results().length === 2 && stopped, 'targeted Stop');
        expect(results()[1]).toMatchObject({ ...ids, status: 'stopped' });
      } else if (status === 'bound') {
        await until(() => inputs.length === 1, 'PI');
        expect(inputs[0]).toMatchObject({ text: 'Tell me more first' });
        expect(JSON.stringify(inputs[0])).not.toContain(item.headline);
        expect(inputs[0]?.homeBriefing).toBeDefined();
        await ask('second');
        await until(() => inputs.length === 2, 'next PI');
        expect(inputs[1]?.homeBriefing).toBeUndefined();
        for (const type of ['jarvis.voice.input_text.ready', 'jarvis.voice.control.ready']) {
          expect(relay.received.filter(e => e.type === type)).toHaveLength(1);
        }
        expect(relay.received.find(e => e.type === 'jarvis.voice.work.active')?.work).toEqual([{ callId: 'first', responseId: 'resp_first' }]);
        const typedId = crypto.randomUUID();
        relay.browser.send(JSON.stringify({ type: 'jarvis.voice.input_text', clientMessageId: typedId, text: 'Hello' }));
        await until(() => relay.received.some(e => e.type === 'jarvis.voice.input_text.receipt'), 'typed after the briefing');
        expect(relay.received.find(e => e.type === 'jarvis.voice.input_text.receipt')).toMatchObject({
          clientMessageId: typedId, status: 'accepted',
        });
      } else {
        await until(() => received(status === 'late dismissal' ? 'stale' : status), 'stopped follow-up');
        expect(relay.received.some(e => e.type === 'jarvis.voice.input_text.ready' || e.type === 'jarvis.voice.control.ready')).toBe(false);
        expect(inputs).toEqual([]);
      }
      expect(warm).not.toHaveBeenCalled();
      expect(reads).toBe(status === 'bound' || status === 'stop' || status === 'late dismissal' ? 3 : 2);
      const wire = JSON.stringify([logs, relay.upstreamEvents, relay.maiEvents]);
      expect(wire).not.toContain(homeBriefingRef.id);
      expect(wire).not.toContain(item.headline);
    });

    it('pins mail to the spoken turn, clears it on a newer revision and never forwards selection to audio or logs',async () => {
      const bound: Array<WindowsTurnOrigin | undefined> = [];
      const logs:string[] = [];
      const relay = await startRelay(storeFor('721'),{async *stream(input) {
        bound.push(windowsOriginForMessage(relay.owner,input.messageId));
        yield 'Done.';
      }},logs);
      relay.app.mailService = {google:{} as never};
      const lease = crypto.randomUUID();
      const connection = relay.broker.connect(relay.owner,() => true,false,lease);
      relay.broker.updateSnapshot(relay.owner,connection.sessionId,{device:{kind:'desktop'},windows:[],contextPanelOpen:true},lease);
      const windowsOrigin = {sessionId:connection.sessionId,surface:'desktop'};
      const mailSelection = {accountId:'account',threadId:'thread',messageId:'syntheticPrivateMailId',revision:'v1'};
      const ask = async (id:string) => {
        const before = bound.length;
        relay.sendUpstream({type:'input_audio_buffer.speech_started',item_id:'item_' + id});
        await relay.commitTurn('item_' + id);
        relay.sendMai({type:'conversation.item.input_audio_transcription.completed',transcript:'Read this ' + id});
        relay.sendUpstream(completedToolResponse(id,VOICE_TOOL_ASK_JARVIS,{request:'Read this ' + id}));
        await until(() => bound.length > before,'mail turn');
        return bound.at(-1)?.mail;
      };
      relay.browser.send(JSON.stringify({type:'jarvis.microphone.active'}));
      relay.browser.send(JSON.stringify({type:'jarvis.voice.input_audio.append',audio:'AAE=',windowsOrigin,mailSelection}));
      await until(() => relay.upstreamEvents.some(e => e.type === 'input_audio_buffer.append'),'audio');
      const first = await ask('selected');
      expect(first?.selection).toEqual(mailSelection);
      relay.browser.send(JSON.stringify({type:'jarvis.voice.windows.context',revision:1,windowsOrigin,mailSelection:null}));
      await until(() => relay.received.some(e => e.type === 'jarvis.voice.windows.context.result' && e.applied),'clear');
      expect(first?.active()).toBe(false);
      expect(await ask('empty')).toBeUndefined();
      expect(JSON.stringify([logs,relay.upstreamEvents,relay.maiEvents])).not.toContain(mailSelection.messageId);
    });

    it('handles Windows context handshake, next-utterance updates, immediate grant revocation, refused updates, and never leaks grants (#2553)', async () => {
      const inputs: ConversationAgentInput[] = [];
      const bound: Array<WindowsTurnOrigin | undefined> = [];
      const ownerRequests: Array<Record<string, unknown> | undefined> = [];
      const logs: string[] = [];
      const relay = await startRelay(
        storeFor('721'),
        {
          async *stream(input) {
            inputs.push(input);
            bound.push(windowsOriginForMessage(relay.owner, input.messageId));
            ownerRequests.push(windowsOwnerRequestForMessage(relay.owner, input.messageId) as unknown as Record<string, unknown> | undefined);
            yield 'Done.';
          },
        },
        logs,
      );

      expect(relay.received.find(event => event.type === 'jarvis.session.ready')).toMatchObject({ windowsVoiceContextUpdates: true });
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));

      const lease = crypto.randomUUID();
      const first = 'web-' + crypto.randomUUID();
      const second = 'web-' + crypto.randomUUID();
      const connection = relay.broker.connect(relay.owner, () => true, false, lease);
      relay.broker.updateSnapshot(relay.owner, connection.sessionId, {
        device: { kind: 'desktop' },
        windows: [{ viewId: first, title: 'Forecast' }, { viewId: second, title: 'Docs' }],
        contextPanelOpen: true,
        controlContext: { revision: 'r-1', surface: 'tasks', targets: [{ ref: 'p1', label: 'Go to Proactive page in Jarvis', actions: ['select'] }], recent: [] },
      }, lease);
      const foreign = relay.broker.connect(relay.owner, () => true, false, crypto.randomUUID());
      const frames: Array<{ kind: string }> = [];
      relay.broker.windowsBrowser.connect(relay.owner, connection.sessionId, (frame) => { frames.push(frame); return true; });

      const results = () => relay.received.filter(event => event.type === 'jarvis.voice.windows.context.result');
      const update = async (revision: number, windowsOrigin: Record<string, unknown>, windowsTabGrant?: string) => {
        const before = results().length;
        relay.browser.send(JSON.stringify({
          type: 'jarvis.voice.windows.context',
          revision,
          windowsOrigin,
          ...(windowsTabGrant ? { windowsTabGrant } : {}),
        }));
        await until(() => results().length > before, `context result ${revision}`);
        return results().at(-1);
      };
      const result = (revision: number, applied: boolean) => ({ type: 'jarvis.voice.windows.context.result', revision, applied });
      const askTurn = async (callId: string) => {
        const before = inputs.length;
        relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: `item_${callId}` });
        await relay.commitTurn(`item_${callId}`);
        relay.sendMai({
          type: 'conversation.item.input_audio_transcription.completed',
          transcript: `Request ${callId}`,
        });
        relay.sendUpstream(completedToolResponse(callId, VOICE_TOOL_ASK_JARVIS, { request: `Request ${callId}` }));
        await until(() => inputs.length > before, `PI turn ${callId}`);
        return { input: inputs.at(-1)!, origin: bound.at(-1) };
      };
      const tab = (tabId: string) => ({ sessionId: connection.sessionId, surface: 'browser', tabId });
      const read = (tabId: string, grant: string) => relay.broker.windowsBrowser.request(
        relay.owner, connection.sessionId, { kind: 'inspect', tabId }, new AbortController().signal, grant,
      );
      const [grant, next, third] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];

      // Before audio binds the call an update changes nothing and does not consume revision 1.
      expect(await update(1, tab(first), grant)).toEqual(result(1, false));
      // Handshake: first audio binds the tab without its grant, then revision 1 adds the grant.
      relay.browser.send(JSON.stringify({ type: 'jarvis.voice.input_audio.append', audio: 'AAE=', windowsOrigin: tab(first) }));
      expect(await update(1, tab(first), grant)).toEqual(result(1, true));
      const shared = await askTurn('shared');
      expect(shared.input).toMatchObject({ windowsSurface: 'browser', windowsVoiceTabShared: true });
      expect(shared.origin).toMatchObject({ clientId: lease, surface: 'browser', tabId: first, grant });
      // The PI turn acts under the real authenticated Voice request, narrowed to the one shared tab (#2611).
      expect(ownerRequests[0]).toMatchObject({ requireSharedScreenContext: true, sharedScreenContext: { windowsTab: { id: first, grant } } });
      expect(shared.input.windowsScreen).toContain('shows its tasks screen now');
      expect(shared.input.windowsScreen).toContain('"Go to Proactive page in Jarvis" ref=p1');

      // An utterance is already heard under `first` + `grant` when Dan switches to `second` + `next`.
      const waiting = read(first, grant);
      const waitingEnd = expect(waiting).rejects.toThrow(/Sharing ended/u);
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_heard' });
      relay.sendMai({
        type: 'conversation.item.input_audio_transcription.delta',
        delta: 'Request heard',
      });
      await settle(liveSockets);
      expect(await update(2, tab(second), next)).toEqual(result(2, true));
      await waitingEnd;
      expect(frames.filter(({ kind }) => kind === 'cancel')).toHaveLength(1);
      await expect(read(first, grant)).rejects.toThrow(/Sharing ended/u);

      // Dispatching that in-flight utterance keeps its pinned tab (`first`) and strips the revoked `grant`.
      await relay.commitTurn('item_heard');
      relay.sendMai({
        type: 'conversation.item.input_audio_transcription.completed',
        transcript: 'Request heard',
      });
      relay.sendUpstream(completedToolResponse('call_heard', VOICE_TOOL_ASK_JARVIS, { request: 'Request heard' }));
      await until(() => inputs.length === 2, 'heard utterance dispatched');
      expect(bound[1]).toEqual({ clientId: lease, ownerId: relay.owner, surface: 'browser', tabId: first, held: expect.any(Function) });
      expect(bound[1]!.held!()).toBe(false);
      expect(inputs[1]?.windowsVoiceTabShared).toBeUndefined();

      // Next utterance picks up `second` + `next`.
      expect((await askTurn('switched')).origin).toMatchObject({ clientId: lease, tabId: second, grant: next });

      // Stale / duplicate revisions are ignored.
      expect(await update(2, tab(first), grant)).toEqual(result(2, false));
      expect(await update(1, tab(first))).toEqual(result(1, false));
      expect((await askTurn('kept')).origin).toMatchObject({ tabId: second, grant: next });

      // Unsharing revokes the active grant immediately.
      expect(await update(3, tab(second))).toEqual(result(3, true));
      await expect(read(second, next)).rejects.toThrow(/Sharing ended/u);
      const unshared = await askTurn('unshared');
      expect(unshared.input.windowsVoiceTabShared).toBeUndefined();
      expect(unshared.origin).toEqual({ clientId: lease, ownerId: relay.owner, surface: 'browser', tabId: second });
      expect(ownerRequests.at(-1)).toBeDefined();
      expect(ownerRequests.at(-1)?.sharedScreenContext).toBeUndefined();

      // Refused updates revoke the active grant and never apply.
      expect(await update(4, tab(first), third)).toEqual(result(4, true));
      expect(await update(5, { sessionId: connection.sessionId, surface: 'desktop' }, crypto.randomUUID())).toEqual(result(5, false));
      await expect(read(first, third)).rejects.toThrow(/Sharing ended/u);
      expect(await update(6, tab(first), 'not-a-grant')).toEqual(result(6, false));
      expect(await update(7, { sessionId: foreign.sessionId, surface: 'browser', tabId: first }, crypto.randomUUID())).toEqual(result(7, false));
      // A refused move never leaves the next words on the tab from before.
      expect((await askTurn('refused')).origin).toEqual({ clientId: lease, ownerId: relay.owner, surface: 'browser' });
      expect(await update(8, { sessionId: connection.sessionId, surface: 'desktop' })).toEqual(result(8, true));
      expect((await askTurn('desktop')).origin).toEqual({ clientId: lease, ownerId: relay.owner, surface: 'desktop' });

      for (const secret of [grant, next, third]) {
        for (const seen of [relay.upstreamEvents, inputs, results(), logs]) {
          expect(JSON.stringify(seen)).not.toContain(secret);
        }
      }
      const outcomes = logs.flatMap(chunk => chunk.split('\n').filter(Boolean))
        .map(line => JSON.parse(line) as Record<string, unknown>)
        .filter(({ msg }) => msg === 'voice.windows_context')
        .map(({ outcome }) => outcome);
      expect(outcomes).toEqual(['unbound', 'shared', 'shared', 'stale', 'stale', 'unshared', 'shared', 'refused', 'refused', 'refused', 'unshared']);

      // Later audio carrying windowsTabGrant closes with 1008.
      const closed = new Promise<number>(resolve => relay.browser.once('close', resolve));
      relay.browser.send(JSON.stringify({
        type: 'jarvis.voice.input_audio.append',
        audio: 'AAE=',
        windowsOrigin: tab(first),
        windowsTabGrant: crypto.randomUUID(),
      }));
      expect(await closed).toBe(1008);
    }, 30_000);

    it('proves control_windows dispatch counts across browser open, shared-tab scroll/stop, workspace nav, terminal errors, and zero Jev on ask_jarvis (#2553 / #2563)', async () => {
      const inputs: ConversationAgentInput[] = [];
      const workspaceSent: Array<Record<string, unknown>> = [];
      const logs: string[] = [];
      let scrolled = false;
      let decisionStep = 0;
      const browserAgent = createBrowserAgent(
        {
          decide: async (request) => {
            if (request.goal.toLowerCase().includes('stop')) {
              return { operation: 'scroll_stop', confidence: 0.96, completesGoal: true };
            }
            return { operation: 'scroll_down', targetIndex: 0, confidence: 0.95, completesGoal: true };
          },
        },
        { generateText: async () => null, verifyCompletion: async () => ({ status: 'not_complete' as const }) },
      );
      const relay = await startRelay(
        storeFor('72058'),
        { async *stream(input) { inputs.push(input); yield 'PI answered.'; } },
        logs,
        {
          reflexClassifier: {
            classify: async (_text, targets) => {
              decisionStep += 1;
              if (decisionStep <= 3) {
                return { addressed: true, intent: 'action', confidence: 0.95, needsConfirmation: false, wholeRequest: true,
                  target: null, terminalCommand: (['missing', 'unsupported', 'ambiguous'] as const)[decisionStep - 1]! };
              }
              const step = decisionStep - 3;
              if (step === 1) {
                return { addressed: true, intent: 'action', confidence: 0.95, needsConfirmation: false, wholeRequest: true,
                  target: targets.find(({ choice }) => choice === 'open_web_youtube') ?? null };
              }
              if (step === 2) {
                return { addressed: true, intent: 'action', confidence: 0.95, needsConfirmation: false, wholeRequest: true,
                  target: targets.find(({ choice }) => choice === 'open_web_orca_new_tab') ?? null };
              }
              if (step === 3) {
                return { addressed: true, intent: 'action', confidence: 0.95, needsConfirmation: false, wholeRequest: true,
                  target: targets.find(({ choice }) => choice === 'browser_shared_page') ?? null };
              }
              if (step === 4) {
                return { addressed: true, intent: 'action', confidence: 0.98, needsConfirmation: false, wholeRequest: true,
                  completeCommand: true,
                  target: targets.find(({ choice }) => choice === 'browser_shared_scroll_stop') ?? null };
              }
              return { addressed: true, intent: 'action', confidence: 0.95, needsConfirmation: false, wholeRequest: true,
                target: targets.find(({ arguments: a }) => a.operation === 'navigate' && a.page === 'notes') ?? null };
            },
          },
          toolCallStore: { record: async () => undefined } as unknown as ToolCallStore,
          modules: [
            createBrowserAgentModule(browserAgent),
            { id: 'workspace-test', tools: [workspaceCommandTool], registerRoutes: async () => {} },
          ],
        },
      );

      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      const lease = crypto.randomUUID();
      const tabId = 'web-' + crypto.randomUUID();
      const grant = crypto.randomUUID();
      const connection = relay.broker.connect(relay.owner, (event, data) => {
        if (event === 'workspace-command' && 'command' in data) {
          workspaceSent.push(data.command as unknown as Record<string, unknown>);
          setImmediate(() => relay.broker.acknowledge(relay.owner, connection.sessionId, data.command.commandId, true));
        }
        return true;
      }, false, lease);
      relay.broker.updateSnapshot(relay.owner, connection.sessionId, {
        device: { kind: 'desktop' },
        windows: [{ viewId: tabId, title: 'Start' }],
        contextPanelOpen: false,
      }, lease);

      const frames: WindowsBrowserFrame[] = [];
      const tabUrls = new Map<string, string>([[tabId, 'https://www.youtube.com/']]);
      const scrollSnapshotId = crypto.randomUUID();
      let scrollInspectCount = 0;
      relay.broker.windowsBrowser.connect(relay.owner, connection.sessionId, (frame) => {
        if (frame.kind === 'cancel') return true;
        frames.push(frame);
        if (frame.kind === 'open') tabUrls.set(frame.tabId, frame.url);
        if (frame.kind === 'act') scrolled = true;
        const isScrollInspect = frame.kind === 'inspect' && frame.tabId === tabId && frames.length > 4;
        if (isScrollInspect) scrollInspectCount += 1;
        setImmediate(() => relay.broker.windowsBrowser.receipt(
          relay.owner, connection.sessionId, frame.id, frame.tabId, true,
          frame.kind === 'open'
            ? { tabId: frame.tabId }
            : frame.kind === 'act'
              ? { acted: true, action: 'scroll', scrollState: frame.input.action === 'scroll' && frame.input.mode === 'stop' ? 'stopped' : 'running' }
              : {
                tabId: frame.tabId,
                snapshotId: isScrollInspect && scrollInspectCount === 1 ? scrollSnapshotId : crypto.randomUUID(),
                title: 'Page',
                url: tabUrls.get(frame.tabId) ?? 'https://www.youtube.com/',
                supportsContinuousScroll: true,
                elements: [
                  { index: 0, role: 'scroll area', name: 'Page', value: scrolled ? 'more above and below' : 'more below' },
                  { index: 1, role: 'link', name: 'Home', value: '' },
                ],
              },
        ));
        return true;
      });

      relay.browser.send(JSON.stringify({
        type: 'jarvis.voice.input_audio.append',
        audio: 'AAE=',
        windowsOrigin: { sessionId: connection.sessionId, surface: 'browser', tabId },
        windowsTabGrant: grant,
      }));
      await until(() => relay.upstreamEvents.some(e => e.type === 'input_audio_buffer.append'), 'first audio forwarded');

      const invokeTool = async (callId: string, name: string, request: string) => {
        relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: `item_${callId}` });
        await relay.commitTurn(`item_${callId}`);
        relay.sendMai({
          type: 'conversation.item.input_audio_transcription.completed',
          transcript: request,
        });
        relay.sendUpstream(completedToolResponse(callId, name, { request }));
        await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === callId), `tool output ${callId}`);
        return functionOutputs(relay.upstreamEvents).find(o => o.callId === callId)!.payload;
      };

      // Terminal no-exec statuses with no earlier action to refer to -> clear spoken message, 0 frames/workspace commands/PI.
      // `ambiguous` comes last: it asks Dan to specify, so words Decision cannot place after it would be his answer.
      for (const [id, label, expectedStatus] of [
        ['call_missing', 'Click the missing thing', 'missing'],
        ['call_unsup', 'Do unsupported action', 'unsupported'],
        ['call_ambig', 'Open the item', 'ambiguous'],
      ] as const) {
        const out = await invokeTool(id, VOICE_TOOL_CONTROL_WINDOWS, label);
        expect(out).toMatchObject({ ok: false, status: expectedStatus });
        expect(out.message).toEqual(expect.any(String));
      }
      expect(frames).toHaveLength(0);
      expect(workspaceSent).toHaveLength(0);
      expect(inputs).toHaveLength(0);

      // 1. Open in shared tab -> 1 open + 1 inspect, 0 PI
      const outYt = await invokeTool('call_yt', VOICE_TOOL_CONTROL_WINDOWS, 'Open YouTube');
      expect(outYt).toMatchObject({ ok: true, status: 'completed' });
      expect(outYt.message).toContain('Opened YouTube.');
      expect(frames.map(f => f.kind)).toEqual(['open', 'inspect']);
      expect(frames[0]).toMatchObject({ kind: 'open', tabId, url: 'https://www.youtube.com/', create: false });
      expect(inputs).toHaveLength(0);

      // 2. Open in new tab -> create: true, fresh tabId, 0 PI
      const beforeOrca = frames.length;
      const outOrca = await invokeTool('call_orca', VOICE_TOOL_CONTROL_WINDOWS, 'Open Orca in a new tab');
      expect(outOrca).toMatchObject({ ok: true, status: 'completed' });
      expect(outOrca.message).toContain('Opened Orca in a new tab.');
      const orcaFrames = frames.slice(beforeOrca);
      expect(orcaFrames.map(f => f.kind)).toEqual(['open', 'inspect']);
      expect(orcaFrames[0]).toMatchObject({ kind: 'open', url: 'https://orca.dev/', create: true });
      expect(orcaFrames[0]!.tabId).not.toBe(tabId);
      expect(inputs).toHaveLength(0);

      // 3. Shared-tab scroll -> inspect, act, inspect, 0 PI
      const beforeScroll = frames.length;
      const outScroll = await invokeTool('call_scroll', VOICE_TOOL_CONTROL_WINDOWS, 'Move down a bit');
      expect(outScroll).toMatchObject({ ok: true, status: 'completed' });
      const scrollFrames = frames.slice(beforeScroll);
      expect(scrollFrames.map(f => f.kind)).toEqual(['inspect', 'act', 'inspect']);
      expect(scrollFrames[1]).toMatchObject({
        kind: 'act',
        tabId,
        input: { action: 'scroll', direction: 'down', elementIndex: 0, snapshotId: scrollSnapshotId },
      });
      expect(inputs).toHaveLength(0);

      // 4. Shared-tab continuous scroll stop -> single act with no extra inspect, 0 PI
      const activeOrigin: WindowsTurnOrigin = { ownerId: relay.owner, clientId: lease, surface: 'browser', tabId, grant };
      relay.broker.recordWindowsBrowserSnapshot(activeOrigin, tabId, {
        supportsContinuousScroll: true,
        snapshotId: 'voice-snap-scroll',
        url: 'https://www.youtube.com/',
      });
      relay.broker.recordWindowsBrowserScrollAct(activeOrigin, tabId, {
        mode: 'continuous',
        direction: 'down',
        scrollState: 'running',
      });
      const beforeStop = frames.length;
      const outStop = await invokeTool('call_stop', VOICE_TOOL_CONTROL_WINDOWS, 'Stop scrolling');
      expect(outStop).toMatchObject({ ok: true, status: 'completed' });
      expect(frames.slice(beforeStop).map(f => f.kind)).toEqual(['act']);
      expect(inputs).toHaveLength(0);

      // 5. Workspace navigation -> 0 PI
      const beforeNav = workspaceSent.length;
      const outNav = await invokeTool('call_nav', VOICE_TOOL_CONTROL_WINDOWS, 'Go to Notes');
      expect(outNav).toMatchObject({ ok: true, status: 'completed' });
      expect(outNav.message).toContain('Opened Notes.');
      expect(workspaceSent.slice(beforeNav)).toEqual([expect.objectContaining({ operation: 'navigate', page: 'notes' })]);
      expect(inputs).toHaveLength(0);
      expect(decisionStep).toBe(8);

      // 9. Personal/current data & follow-up via ask_jarvis -> PI directly with ZERO Jev/Decision calls!
      const outAgenda = await invokeTool('call_agenda', VOICE_TOOL_ASK_JARVIS, 'What is on my agenda today?');
      expect(outAgenda).toMatchObject({ ok: true, outcome: 'ok', answer: 'PI answered.' });
      expect(inputs).toHaveLength(1);
      expect(decisionStep).toBe(8);

      const fastPathLogs = logs.flatMap(c => c.split('\n').filter(Boolean))
        .map(line => JSON.parse(line) as Record<string, unknown>)
        .filter(({ msg }) => msg === 'voice.fast_path_turn');
      expect(fastPathLogs.map(({ terminalStatus }) => terminalStatus))
        .toEqual(['missing', 'unsupported', 'ambiguous', 'completed', 'completed', 'completed', 'completed', 'completed']);
    }, 30_000);

    it('gives PI a spoken compound request once from its control call, announced as stoppable work, with no second attempt', async () => {
      const inputs: ConversationAgentInput[] = [];
      let classified = 0;
      const relay = await startRelay(
        storeFor('72059'),
        { async *stream(input) {
          inputs.push(input);
          // As pc_open does with the window it put in front.
          if (inputs.length === 1 && input.pcTurn) {
            input.pcTurn.used = { windowId: 'w-1' };
            input.pcTurn.target = { windowId: 'w-1' };
          }
          yield 'Typed hello in Notepad.';
        } },
        undefined,
        {
          headers: { 'x-jarvis-voice-scope': 'windows' },
          reflexClassifier: {
            classify: async () => {
              classified += 1;
              return { addressed: true, intent: 'action', confidence: 0.95, needsConfirmation: false, wholeRequest: false, target: null };
            },
          },
          toolCallStore: { record: async () => undefined } as unknown as ToolCallStore,
        },
      );
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      const lease = crypto.randomUUID();
      const connection = relay.broker.connect(relay.owner, () => true, false, lease);
      relay.broker.updateSnapshot(relay.owner, connection.sessionId,
        { device: { kind: 'desktop' }, windows: [], contextPanelOpen: false }, lease);
      relay.browser.send(JSON.stringify({
        type: 'jarvis.voice.input_audio.append', audio: 'AAE=',
        windowsOrigin: { sessionId: connection.sessionId, surface: 'desktop' },
      }));
      await until(() => relay.upstreamEvents.some(e => e.type === 'input_audio_buffer.append'), 'first audio forwarded');

      const control = async (callId: string) => {
        relay.sendUpstream(completedToolResponse(callId, VOICE_TOOL_CONTROL_WINDOWS, { request: 'Open Notepad and type hello' }));
        await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === callId), `tool output ${callId}`);
        return functionOutputs(relay.upstreamEvents).find(o => o.callId === callId)!.payload;
      };
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_compound' });
      await relay.commitTurn('item_compound');
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Open Notepad and type hello' });

      expect(await control('call_compound')).toMatchObject({ ok: true, answer: 'Typed hello in Notepad.' });
      expect(inputs.map(({ text }) => text)).toEqual(['Open Notepad and type hello']);
      expect(relay.received.filter(e => e.type === 'jarvis.voice.work.active').map(e => e.work)).toContainEqual(
        [expect.objectContaining({ callId: 'call_compound' })]);
      // The relay ties an utterance to one response, so a repeated call cannot run either path again.
      expect(await control('call_resumed')).toMatchObject({ ok: false, status: 'uncorrelated_turn' });
      expect(inputs).toHaveLength(1);
      expect(classified).toBe(1);

      // The next words come through the other tool and stay on the window PI opened.
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_back' });
      await relay.commitTurn('item_back');
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Actually go back' });
      relay.sendUpstream(completedToolResponse('call_back', VOICE_TOOL_ASK_JARVIS, { request: 'Actually go back' }));
      await until(() => inputs.length === 2, 'PI got the follow-up');
      expect(inputs[1]!.pcTurn?.target).toEqual({ windowId: 'w-1', carried: true });
    });

    it('proves real /voice relay Windows v2 Decision integration: v2 control, show-data, safe PC tool, single-attempt failure receipts (429/404/bad JSON -> 1 POST, 0 PI), mid-utterance grant revocation, replay ledger, and cancellation (#2563)', async () => {
      const choiceAnswer = (choice: string, confidence = 0.99) => ({ type: 'choice' as const, choice, confidence });
      const noulAnswer = (noul: number) => ({ type: 'noul' as const, noul });
      const makeAnswers = (
        req: ReflexDecisionRequestShape,
        overrides: Record<string, unknown>,
      ): { answers: Record<string, unknown> } => {
        const answers: Record<string, unknown> = {};
        for (const [key, q] of Object.entries(req.questions)) {
          if (Object.hasOwn(overrides, key)) {
            answers[key] = overrides[key];
            continue;
          }
          const type = (q as { type?: string }).type;
          if (type === 'noul') {
            const positive = key === 'addressed' || key === 'whole_request' || key === 'complete_command' || key === 'win_app_single_action';
            answers[key] = noulAnswer(positive ? 0.98 : 0.02);
          } else if (type === 'choice') {
            const criteria = (q as { criteria: Record<string, string> }).criteria;
            const fallback = Object.hasOwn(criteria, 'none')
              ? 'none'
              : Object.hasOwn(criteria, 'unspecified')
                ? 'unspecified'
                : Object.hasOwn(criteria, 'main_agent')
                  ? 'main_agent'
                  : Object.keys(criteria)[0]!;
            answers[key] = choiceAnswer(fallback, 0.98);
          }
        }
        return { answers };
      };

      const v2Snapshot: WorkspaceSnapshot = {
        contextPanelOpen: false,
        view: { page: 'home' },
        device: { kind: 'desktop' },
        windows: [{ viewId: 'win-notes', title: 'Notes', state: 'open', front: true }],
        controlContext: {
          version: 2,
          revision: 'rev-voice-v2',
          surface: 'home',
          targets: [
            { ref: 'dark_mode', label: 'Dark mode', actions: ['enable', 'disable'], checked: false },
          ],
          recent: [],
          showData: [{ topic: 'steps', periods: ['today', 'week'] }],
        },
      };

      const decisionBodies: ReflexDecisionRequestShape[] = [];
      let decisionFetchCalls = 0;
      let nextDecisionHandler: (body: ReflexDecisionRequestShape, signal?: AbortSignal) => Promise<Response> | Response =
        () => new Response('unset', { status: 500 });
      const decisions = createDecisionResolver({
        getProvider: async () => 'microsoft',
        getJevApiKey: async () => undefined,
        microsoft: {
          hosts: [
            'https://foundry-voice-a.services.ai.azure.com',
            'https://foundry-voice-b.services.ai.azure.com',
          ],
          deployment: 'decision-1',
          getToken: async () => 'ms-test-token',
        },
        fetcher: async (_url, init) => {
          decisionFetchCalls += 1;
          const body = JSON.parse(String(init?.body)) as ReflexDecisionRequestShape;
          decisionBodies.push(body);
          return nextDecisionHandler(body, init?.signal ?? undefined);
        },
      });
      const reflexClassifier = createJevReflexClassifier(decisions.resolve, decisions.fetch);

      const pcMediaCalls: Array<Record<string, unknown>> = [];
      const pcMediaTool: RegisteredTool = {
        name: 'pc_media',
        moduleId: 'pc',
        description: 'Control PC media playback',
        inputSchema: { type: 'object', properties: { action: { type: 'string' } } },
        reflexSafe: true,
        execute: async (args) => {
          pcMediaCalls.push(args as Record<string, unknown>);
          return { ok: true, applied: true, action: (args as { action?: string }).action ?? 'play_pause' };
        },
      };

      const healthQueryTool: RegisteredTool = {
        name: 'health_query',
        moduleId: 'health',
        description: 'Health query stub',
        inputSchema: { type: 'object', properties: {} },
        execute: async () => ({
          status: 'available',
          items: [{ metric_date: new Date().toISOString().slice(0, 10), value: 6540 }],
          coverage: { returned: 1, hasMore: false, next: null, sourceCompleteness: 'unknown' as const },
        }),
      };

      const piInputs: ConversationAgentInput[] = [];
      const relay = await startRelay(
        storeFor('901'),
        { async *stream(input) { piInputs.push(input); yield 'PI voice answer.'; } },
        undefined,
        {
          reflexClassifier,
          toolCallStore: { record: async () => undefined } as unknown as ToolCallStore,
          modules: [
            { id: 'workspace-v2-voice', tools: [workspaceCommandTool], registerRoutes: async () => {} },
            { id: 'pc', tools: [pcMediaTool], registerRoutes: async () => {} },
            { id: 'health', tools: [healthQueryTool], registerRoutes: async () => {} },
          ],
        },
      );

      const lease = crypto.randomUUID();
      const grantA = crypto.randomUUID();
      const tabId = `web-${crypto.randomUUID()}`;
      const workspaceCommandsSent: WorkspaceCommand[] = [];
      const connection = relay.broker.connect(
        relay.owner,
        (event, data) => {
          if (event === 'workspace-command' && 'command' in data) {
            const cmd = data.command as WorkspaceCommand;
            workspaceCommandsSent.push(cmd);
            setImmediate(() =>
              relay.broker.acknowledge(
                relay.owner, connection.sessionId, cmd.commandId, true,
                undefined, undefined, undefined, undefined, lease,
              ),
            );
          }
          return true;
        },
        false,
        lease,
      );
      relay.broker.updateSnapshot(relay.owner, connection.sessionId, {
        ...v2Snapshot,
        windows: [...v2Snapshot.windows, { viewId: tabId, title: 'Docs', state: 'open' }],
      }, lease);

      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      relay.browser.send(JSON.stringify({
        type: 'jarvis.voice.input_audio.append',
        audio: 'AAE=',
        windowsOrigin: { sessionId: connection.sessionId, surface: 'browser', tabId },
        windowsTabGrant: grantA,
      }));
      await until(() => relay.upstreamEvents.some(e => e.type === 'input_audio_buffer.append'), 'voice audio forwarded');
      expect(relay.broker.windowsBrowser.isRevoked(grantA)).toBe(false);

      const runControl = async (callId: string, text: string) => {
        relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: `item_${callId}` });
        await relay.commitTurn(`item_${callId}`);
        relay.sendMai({
          type: 'conversation.item.input_audio_transcription.completed',
          transcript: text,
        });
        relay.sendUpstream(completedToolResponse(callId, VOICE_TOOL_CONTROL_WINDOWS, { request: text }));
        await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === callId), `output ${callId}`);
        return functionOutputs(relay.upstreamEvents).find(o => o.callId === callId)!.payload;
      };

      // 1. The share of the tab Dan spoke on ends before control_windows dispatch -> that request has no Windows
      //    access at all: no Decision POST, no workspace command, no PI fallback.
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_rev_1' });
      await relay.commitTurn('item_rev_1');
      relay.sendMai({
        type: 'conversation.item.input_audio_transcription.completed',
        transcript: 'Turn on Dark mode',
      });
      await settle(liveSockets);
      relay.browser.send(JSON.stringify({
        type: 'jarvis.voice.windows.context',
        revision: 1,
        windowsOrigin: { sessionId: connection.sessionId, surface: 'desktop' },
      }));
      await until(
        () => relay.received.some(e => e.type === 'jarvis.voice.windows.context.result' && e.revision === 1),
        'context update ack',
      );
      expect(relay.broker.windowsBrowser.isRevoked(grantA)).toBe(true);

      nextDecisionHandler = (body) => {
        expect(Object.hasOwn(body.questions, 'complete_command')).toBe(false);
        expect((body.questions.whole_request as { instructions: string }).instructions).toBe(
          WINDOWS_APP_V2_WHOLE_REQUEST_INSTRUCTIONS,
        );
        return new Response(
          JSON.stringify(makeAnswers(body, {
            addressed: noulAnswer(0.99),
            intent: choiceAnswer('action', 0.99),
            target: choiceAnswer('main_agent', 0.96),
            whole_request: noulAnswer(0.99),
            win_app_route: choiceAnswer('control', 0.99),
            win_app_control_action: choiceAnswer('enable', 0.99),
            win_app_control_target: choiceAnswer('t_0', 0.99),
          })),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      };
      relay.sendUpstream(completedToolResponse('call_v2_ended', VOICE_TOOL_CONTROL_WINDOWS, { request: 'Turn on Dark mode' }));
      await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_v2_ended'), 'ended share output');
      expect(functionOutputs(relay.upstreamEvents).find(o => o.callId === 'call_v2_ended')!.payload)
        .toMatchObject({ ok: false, status: 'unavailable' });
      expect(decisionFetchCalls).toBe(0);
      expect(workspaceCommandsSent).toHaveLength(0);
      expect(piInputs).toHaveLength(0);

      // The next words are heard under the new desktop context and work: recorded in windowsAppTurnLedger once.
      const claimSpy = vi.spyOn(relay.app.uiNavigation, 'claimTurnExecution');
      expect(await runControl('call_v2_ctrl_1', 'Turn on Dark mode')).toMatchObject({ ok: true });
      expect(decisionFetchCalls).toBe(1);
      expect(decisionBodies[0]!.state.windows_surface).toBe('desktop');
      expect(decisionBodies[0]!.state.windows_tab_shared).toBe(false);
      expect(workspaceCommandsSent).toHaveLength(1);
      expect(workspaceCommandsSent[0]).toMatchObject({ operation: 'control', ref: 'dark_mode', action: 'enable' });
      expect(piInputs).toHaveLength(0);

      // Verify turn ledger recorded call_v2_ctrl_1 for once-only replay protection
      const pinnedOrigin: WindowsTurnOrigin = { clientId: lease, ownerId: relay.owner, surface: 'desktop' };
      const fakeReq = { principal: { objectId: relay.owner }, server: relay.app } as unknown as Parameters<typeof lookupSequentialWindowsAppDecisionOutcome>[0];
      // The ledger is keyed by the stable spoken-utterance group, not by the provider call ID.
      const utteranceGroupId = claimSpy.mock.calls.find(call => call[2] === 'control_windows')![1];
      claimSpy.mockRestore();
      const ledgerHit = windowsTurn.run(pinnedOrigin, () =>
        lookupSequentialWindowsAppDecisionOutcome(fakeReq, {
          text: 'Turn on Dark mode',
          channel: 'voice',
          voiceMode: 'final',
          turnId: utteranceGroupId,
          origin: pinnedOrigin,
          turnLedger: relay.app.windowsAppTurnLedger,
        }),
      );
      expect(ledgerHit.status).toBe('replay');
      if (ledgerHit.status === 'replay') {
        expect(ledgerHit.outcome.kind).toBe('control_applied');
        expect(ledgerHit.outcome.dispatched).toBe(true);
      }

      // 2. v2 show-data (steps) -> picks up new 'desktop' context, 1 Decision POST, 1 show_data dispatch, 0 PI
      nextDecisionHandler = (body) =>
        new Response(
          JSON.stringify(makeAnswers(body, {
            addressed: noulAnswer(0.99),
            intent: choiceAnswer('question', 0.98),
            target: choiceAnswer('main_agent', 0.96),
            whole_request: noulAnswer(0.99),
            win_app_route: choiceAnswer('show_data', 0.99),
            win_app_data_topic: choiceAnswer('steps', 0.99),
            win_app_data_mode: choiceAnswer('data', 0.99),
            win_app_data_period: choiceAnswer('today', 0.99),
          })),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      const showDataOut = await runControl('call_v2_steps', 'Show my steps today');
      expect(showDataOut).toMatchObject({ ok: true, status: 'completed' });
      expect(decisionBodies[1]!.state.windows_surface).toBe('desktop');
      expect(workspaceCommandsSent).toHaveLength(2);
      expect(workspaceCommandsSent[1]).toMatchObject({ operation: 'show-data', topic: 'steps' });
      expect(piInputs).toHaveLength(0);

      // 3. Safe PC media tool -> 1 Decision POST, 1 pc_media call, 0 PI
      nextDecisionHandler = (body) => {
        const targetOverride: Record<string, unknown> = {};
        for (const [qKey, q] of Object.entries(body.questions)) {
          if (!qKey.startsWith('target')) continue;
          const criteria = (q as { criteria?: Record<string, string> }).criteria ?? {};
          const match = Object.entries(criteria).find(([, desc]) => desc.includes('"action":"play_pause"'));
          if (match) targetOverride[qKey] = choiceAnswer(match[0], 0.99);
        }
        return new Response(
          JSON.stringify(makeAnswers(body, {
            addressed: noulAnswer(0.99),
            intent: choiceAnswer('action', 0.99),
            ...targetOverride,
            whole_request: noulAnswer(0.99),
            win_app_route: choiceAnswer('noncommand', 0.99),
          })),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      };
      const pcOut = await runControl('call_pc_media', 'Pause music');
      expect(pcOut).toMatchObject({ ok: true, status: 'completed' });
      expect(pcMediaCalls).toHaveLength(1);
      expect(piInputs).toHaveLength(0);

      // 4. Single-attempt failure receipts (429, 404, bad JSON) -> 1 POST each, ZERO retries, ZERO automatic PI fallback!
      const callsBeforeFailures = decisionFetchCalls;
      nextDecisionHandler = () => new Response('rate limited', { status: 429 });
      const fail429 = await runControl('call_fail_429', 'Turn on Dark mode');
      expect(fail429).toMatchObject({ ok: false });
      expect(decisionFetchCalls).toBe(callsBeforeFailures + 1);

      nextDecisionHandler = () => new Response('not found', { status: 404 });
      const fail404 = await runControl('call_fail_404', 'Turn on Dark mode');
      expect(fail404).toMatchObject({ ok: false });
      expect(decisionFetchCalls).toBe(callsBeforeFailures + 2);

      nextDecisionHandler = () => new Response('not-json{{{', { status: 200, headers: { 'content-type': 'application/json' } });
      const failJson = await runControl('call_fail_json', 'Turn on Dark mode');
      expect(failJson).toMatchObject({ ok: false });
      expect(decisionFetchCalls).toBe(callsBeforeFailures + 3);
      expect(piInputs).toHaveLength(0);

      // 5. Cancellation/takeover of an in-flight control_windows call aborts the first without poisoning the replacement
      let firstDecisionStarted = false;
      let firstAborted = false;
      nextDecisionHandler = (_body, signal) => {
        firstDecisionStarted = true;
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            firstAborted = true;
            reject(new DOMException('Aborted', 'AbortError'));
          }, { once: true });
        });
      };
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_cancel_first' });
      await relay.commitTurn('item_cancel_first');
      relay.sendMai({
        type: 'conversation.item.input_audio_transcription.completed',
        transcript: 'Turn on Dark mode',
      });
      relay.sendUpstream(completedToolResponse('call_cancel_first', VOICE_TOOL_CONTROL_WINDOWS, { request: 'Turn on Dark mode' }));
      await until(() => firstDecisionStarted, 'first control decision started');

      nextDecisionHandler = (body) =>
        new Response(
          JSON.stringify(makeAnswers(body, {
            addressed: noulAnswer(0.99),
            intent: choiceAnswer('action', 0.99),
            target: choiceAnswer('main_agent', 0.96),
            whole_request: noulAnswer(0.99),
            win_app_route: choiceAnswer('control', 0.99),
            win_app_control_action: choiceAnswer('enable', 0.99),
            win_app_control_target: choiceAnswer('t_0', 0.99),
          })),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      const replaced = await runControl('call_cancel_second', 'Turn on Dark mode');
      expect(firstAborted).toBe(true);
      expect(replaced).toMatchObject({ ok: true, status: 'completed' });
      expect(functionOutputs(relay.upstreamEvents).find(o => o.callId === 'call_cancel_first')?.payload).toMatchObject({
        ok: false,
        status: 'interrupted_after_dispatch',
        interrupted: true,
        uncertainEffect: true,
      });
      expect(workspaceCommandsSent).toHaveLength(3);
      expect(piInputs).toHaveLength(0);
    }, 30_000);
  });

  describe('Independent review regression guards (#2600)', () => {
    it('binds input_audio_buffer.committed to owner group without item_id on speech_started, trusts delayed final ASR over model paraphrase, and preserves follow-up context', async () => {
      const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
      const piInputs: ConversationAgentInput[] = [];
      const relay = await startRelay(
        storeFor('750', writes),
        {
          async *stream(input) {
            piInputs.push(input);
            yield piInputs.length === 1 ? 'Your flight to Aarhus is at 08:30.' : 'Gate B4.';
          },
        },
      );

      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));

      // Turn 1: speech_started lacks item_id; input_audio_buffer.committed supplies item_id; response.done arrives BEFORE ASR finishes
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started' });
      await relay.commitTurn('item_late_asr_1');
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_late_asr_1' } });
      relay.sendUpstream(completedToolResponse(
        'call_late_1',
        VOICE_TOOL_ASK_JARVIS,
        { request: 'Paraphrased travel query from model' },
        'resp_late_asr_1',
      ));
      await settle(liveSockets);
      // Must wait for final ASR instead of dispatching or persisting model paraphrase
      expect(piInputs).toHaveLength(0);
      expect(writes).toHaveLength(0);

      // Final ASR arrives from MAI (with independent/id-less frame) with Dan's actual words -> persisted once and forwarded verbatim to PI
      relay.sendMai({
        type: 'conversation.item.input_audio_transcription.completed',
        item_id: 'mai_independent_late_1',
        transcript: 'Hvornår går mit fly til Aarhus?',
      });
      await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_late_1'), 'turn 1 PI output');
      expect(piInputs[0]?.text).toBe('Hvornår går mit fly til Aarhus?');
      expect(writes.filter(w => w.role === 'dan')).toHaveLength(1);
      expect(writes[0]?.text).toBe('Hvornår går mit fly til Aarhus?');

      // Model speaks answer to Turn 1
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_ans_1' } });
      relay.sendUpstream({
        type: 'response.output_audio_transcript.done',
        response_id: 'resp_ans_1',
        transcript: 'Your flight to Aarhus is at 08:30.',
      });
      relay.sendUpstream({ type: 'response.done', response: { id: 'resp_ans_1', status: 'completed' } });
      await until(() => writes.length === 2, 'turn 1 answer persisted');

      // Short follow-up turn preserves prior conversational context via voiceConversationContext
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_followup_2' });
      await relay.commitTurn('item_followup_2');
      relay.sendMai({
        type: 'conversation.item.input_audio_transcription.completed',
        transcript: 'Which gate?',
      });
      relay.sendUpstream(completedToolResponse('call_followup_2', VOICE_TOOL_ASK_JARVIS, { request: 'Which gate?' }, 'resp_followup_2'));
      await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_followup_2'), 'turn 2 PI output');
      expect(piInputs[1]?.text).toBe('Which gate?');
      expect(piInputs[1]?.voiceConversationContext).toContain('Hvornår går mit fly til Aarhus?');
      expect(piInputs[1]?.voiceConversationContext).toContain('Your flight to Aarhus is at 08:30.');
    });

    it('stores and shows a direct reply after the owner words it answers when the reply completes before the MAI final', async () => {
      const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
      const piInputs: ConversationAgentInput[] = [];
      const relay = await startRelay(
        storeFor('3001', writes),
        { async *stream(input) { piInputs.push(input); yield 'Done.'; } },
      );

      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_one' });
      await relay.commitTurn('item_one');
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_one' } });
      relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: 'resp_one', transcript: 'I like the blue one.' });
      relay.sendUpstream({ type: 'response.done', response: { id: 'resp_one', status: 'completed' } });
      await settle(liveSockets);
      // Waiting for the final holds the reply back instead of storing it first.
      expect(writes).toHaveLength(0);
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Which colour do you like?' });
      await until(() => writes.length === 2, 'both rows stored');
      expect(writes.map(w => `${w.role}:${w.text}`)).toEqual(['dan:Which colour do you like?', 'jarvis:I like the blue one.']);

      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_two' });
      await relay.commitTurn('item_two');
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Show me that one.' });
      relay.sendUpstream(completedToolResponse('call_two', VOICE_TOOL_ASK_JARVIS, { request: 'Show me green' }, 'resp_two'));
      await until(() => piInputs.length === 1, 'PI turn');
      expect(piInputs[0]?.text).toBe('Show me that one.');
      expect(piInputs[0]?.voiceConversationContext).toBe('Dan: Which colour do you like?\nJarvis: I like the blue one.');
      expect(writes.filter(w => w.role === 'dan').map(w => w.text)).toEqual(['Which colour do you like?', 'Show me that one.']);
      expect(writes.filter(w => w.role === 'jarvis')).toHaveLength(1);
    });

    it('stores a reply after a bounded wait when its owner final never arrives, and orders a late final before it without duplicates', async () => {
      const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
      const piInputs: ConversationAgentInput[] = [];
      const relay = await startRelay(
        storeFor('3002', writes),
        { async *stream(input) { piInputs.push(input); yield 'Done.'; } },
      );

      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_one' });
      await relay.commitTurn('item_one');
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_one' } });
      relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: 'resp_one', transcript: 'I like the blue one.' });
      relay.sendUpstream({ type: 'response.done', response: { id: 'resp_one', status: 'completed' } });
      await until(() => writes.length === 1, 'reply stored after the bounded wait');
      expect(writes[0]).toMatchObject({ role: 'jarvis', text: 'I like the blue one.' });

      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Which colour do you like?' });
      await until(() => writes.length === 2, 'late owner final stored');
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_two' });
      await relay.commitTurn('item_two');
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Show me that one.' });
      relay.sendUpstream(completedToolResponse('call_two', VOICE_TOOL_ASK_JARVIS, { request: 'Show me green' }, 'resp_two'));
      await until(() => piInputs.length === 1, 'PI turn');
      expect(piInputs[0]?.voiceConversationContext).toBe('Dan: Which colour do you like?\nJarvis: I like the blue one.');
      expect(writes.filter(w => w.text === 'I like the blue one.')).toHaveLength(1);
      expect(writes.filter(w => w.text === 'Which colour do you like?')).toHaveLength(1);
    });

    it('stores a direct reply before ending the session when the owner ends the call before the MAI final', async () => {
      const events: Array<{ role: string; text: string }> = [];
      const store = storeFor('3003', undefined) as unknown as {
        endSession: () => Promise<boolean>;
        addMessage: (input: { role: string; text: string; sessionId: string; model: string | null }) => Promise<unknown>;
      };
      const addMessage = store.addMessage;
      store.addMessage = async (input) => {
        events.push({ role: input.role, text: input.text });
        return await addMessage(input);
      };
      store.endSession = async () => {
        events.push({ role: 'end', text: '' });
        return true;
      };
      const relay = await startRelay(
        store as unknown as ConversationStore,
        { async *stream() { yield 'Done.'; } },
      );

      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_one' });
      await relay.commitTurn('item_one');
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_one' } });
      relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: 'resp_one', transcript: 'I like the blue one.' });
      relay.sendUpstream({ type: 'response.done', response: { id: 'resp_one', status: 'completed' } });
      await settle(liveSockets);
      relay.browser.send(JSON.stringify({ type: 'jarvis.session.end' }));
      await until(() => events.some(e => e.role === 'end'), 'session ended');
      expect(events.map(e => `${e.role}:${e.text}`)).toEqual(['jarvis:I like the blue one.', 'end:']);
    });

    it('keeps the newest answer text and one row when a partial and the final reply are written while the owner final is pending', async () => {
      const ops: Array<{ op: 'add' | 'update'; role: string; text: string }> = [];
      const rows = new Map<string, { role: string; text: string }>();
      let seq = 0;
      let answerOwner: string | undefined;
      const store = {
        createSession: async () => ({ id: '3004', channel: 'voice', language: 'en', startedAt: new Date(), endedAt: null }),
        endSession: async () => true,
        addMessage: async (input: { sessionId: string; role: string; text: string; model: string | null; replyToTurnId?: string }) => {
          if (input.role === 'jarvis') answerOwner = input.replyToTurnId;
          seq += 1;
          const id = `3004-${seq}`;
          ops.push({ op: 'add', role: input.role, text: input.text });
          rows.set(id, { role: input.role, text: input.text });
          return { id, sessionId: input.sessionId, role: input.role, text: input.text, model: input.model, at: new Date() };
        },
        updateMessage: async (input: { messageId: string; sessionId: string; role: string; text: string; replyToTurnId?: string }) => {
          if (input.role === 'jarvis' && input.replyToTurnId) answerOwner = input.replyToTurnId;
          ops.push({ op: 'update', role: input.role, text: input.text });
          rows.set(input.messageId, { role: input.role, text: input.text });
          return { id: input.messageId, sessionId: input.sessionId, role: input.role, text: input.text, model: null, at: new Date() };
        },
      } as unknown as ConversationStore;
      const relay = await startRelay(store, { async *stream() { yield 'Done.'; } });

      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_one' });
      await relay.commitTurn('item_one');
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_one' } });
      relay.sendUpstream({ type: 'response.output_audio_transcript.delta', response_id: 'resp_one', item_id: 'out_one', delta: 'I like ' });
      await settle(liveSockets);
      clock.runTo(clock.now() + 3_100);
      relay.sendUpstream({ type: 'response.output_audio_transcript.delta', response_id: 'resp_one', item_id: 'out_one', delta: 'the blue' });
      await settle(liveSockets);
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Which colour do you like?' });
      relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: 'resp_one', transcript: 'I like the blue one.' });
      relay.sendUpstream({ type: 'response.done', response: { id: 'resp_one', status: 'completed' } });
      await until(() => [...rows.values()].some(r => r.role === 'jarvis' && r.text === 'I like the blue one.'), 'final reply stored');
      await settle(liveSockets);

      expect(ops.filter(o => o.op === 'add').map(o => o.role)).toEqual(['dan', 'jarvis']);
      const jarvisTexts = ops.filter(o => o.role === 'jarvis').map(o => o.text);
      expect(jarvisTexts.at(-1)).toBe('I like the blue one.');
      expect([...rows.values()].filter(r => r.role === 'jarvis')).toEqual([{ role: 'jarvis', text: 'I like the blue one.' }]);
      expect(answerOwner).toBe('3004-1');
    });

    it('never splits output responses or writes duplicate SQL rows across >600ms speech pauses', async () => {
      const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
      const relay = await startRelay(
        storeFor('751', writes),
        { async *stream() { yield 'unused'; } },
      );

      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_pause_1' } });
      relay.sendUpstream({
        type: 'response.output_audio_transcript.delta',
        response_id: 'resp_pause_1',
        item_id: 'out_pause_1',
        delta: 'First half before pause, ',
      });

      // Wait longer than the old 600ms quiet heuristic
      await new Promise(resolve => setTimeout(resolve, 750));
      expect(relay.received.filter(e => e.type === 'jarvis.voice.response.completed')).toHaveLength(0);

      relay.sendUpstream({
        type: 'response.output_audio_transcript.delta',
        response_id: 'resp_pause_1',
        item_id: 'out_pause_1',
        delta: 'second half after pause.',
      });
      relay.sendUpstream({
        type: 'response.output_audio_transcript.done',
        response_id: 'resp_pause_1',
        item_id: 'out_pause_1',
        transcript: 'First half before pause, second half after pause.',
      });
      relay.sendUpstream({ type: 'response.done', response: { id: 'resp_pause_1', status: 'completed' } });
      await until(() => relay.received.some(e => e.type === 'jarvis.voice.response.completed'), 'response completed');

      expect(relay.received.filter(e => e.type === 'jarvis.voice.response.completed')).toHaveLength(1);
      expect(writes.filter(w => w.role === 'jarvis')).toHaveLength(1);
      expect(writes[0]?.text).toBe('First half before pause, second half after pause.');
    });

    it('executes multiple read-only calls with one single resume, refuses mixed/ambiguous mutations without executing, and distinguishes cancelled_before_dispatch', async () => {
      const piInputs: ConversationAgentInput[] = [];
      const reflexSpy = vi.fn();
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
      const work = workHost();
      const relay = await startRelay(
        storeFor('752'),
        {
          async *stream(input, _instructions, signal) {
            piInputs.push(input);
            if (input.text.includes('hold')) {
              await new Promise<void>((resolve, reject) => {
                releaseFirst = resolve;
                signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
              });
            }
            yield `Answer ${piInputs.length}`;
          },
        },
        undefined,
        { reflexClassifier: { classify: reflexSpy }, workControl: work.host },
      );

      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));

      // 1. Multiple ask_jarvis calls in one completed response -> refused_ambiguous for all slots, 0 PI executions, ONE response.create
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_multi_1' });
      await relay.commitTurn('item_multi_1');
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Check calendar and weather' });
      const resumesBefore = relay.upstreamEvents.filter(e => e.type === 'response.create').length;
      relay.sendUpstream({
        type: 'response.done',
        response: {
          id: 'resp_multi_1',
          status: 'completed',
          output: [
            { type: 'function_call', call_id: 'call_m1', name: VOICE_TOOL_ASK_JARVIS, arguments: JSON.stringify({ request: 'Check calendar' }) },
            { type: 'function_call', call_id: 'call_m2', name: VOICE_TOOL_ASK_JARVIS, arguments: JSON.stringify({ request: 'Check weather' }) },
          ],
        },
      });
      await until(
        () => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_m2'),
        'both multi-call outputs sent',
      );
      expect(functionOutputs(relay.upstreamEvents).find(o => o.callId === 'call_m1')?.payload).toMatchObject({ ok: false, status: 'refused_ambiguous' });
      expect(functionOutputs(relay.upstreamEvents).find(o => o.callId === 'call_m2')?.payload).toMatchObject({ ok: false, status: 'refused_ambiguous' });
      expect(piInputs).toHaveLength(0);
      expect(relay.upstreamEvents.filter(e => e.type === 'response.create').length - resumesBefore).toBe(1);

      // 2. Mixed ask_jarvis + control_windows in one response -> refused_ambiguous for both, 0 PI / 0 Jev executed
      const piCountBefore = piInputs.length;
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_mixed_1' });
      await relay.commitTurn('item_mixed_1');
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Check mail and close tab' });
      relay.sendUpstream({
        type: 'response.done',
        response: {
          id: 'resp_mixed_1',
          status: 'completed',
          output: [
            { type: 'function_call', call_id: 'call_mix_1', name: VOICE_TOOL_ASK_JARVIS, arguments: JSON.stringify({ request: 'Check mail' }) },
            { type: 'function_call', call_id: 'call_mix_2', name: VOICE_TOOL_CONTROL_WINDOWS, arguments: JSON.stringify({ request: 'Close tab' }) },
          ],
        },
      });
      await until(
        () => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_mix_2'),
        'mixed mutation refusal',
      );
      expect(functionOutputs(relay.upstreamEvents).find(o => o.callId === 'call_mix_1')?.payload).toMatchObject({ ok: false, status: 'refused_ambiguous' });
      expect(functionOutputs(relay.upstreamEvents).find(o => o.callId === 'call_mix_2')?.payload).toMatchObject({ ok: false, status: 'refused_ambiguous' });
      expect(piInputs).toHaveLength(piCountBefore);
      expect(reflexSpy).not.toHaveBeenCalled();

      // 3. Speaking over a lookup that has already started leaves it running until it is named; a request that never reached
      //    dispatch (its transcript has not arrived) is cancelled_before_dispatch without running PI.
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_barge_dispatch' });
      await relay.commitTurn('item_barge_dispatch');
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Please hold this request' });
      relay.sendUpstream({
        type: 'response.done',
        response: {
          id: 'resp_barge_dispatch',
          status: 'completed',
          output: [
            { type: 'function_call', call_id: 'call_bd_1', name: VOICE_TOOL_ASK_JARVIS, arguments: JSON.stringify({ request: 'Please hold' }) },
          ],
        },
      });
      await until(() => piInputs.length === piCountBefore + 1, 'slot 1 dispatched');
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_barge_interrupt' });
      await settle(liveSockets);
      expect(functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_bd_1')).toBe(false);
      expect(work.controls.get('752')?.stopWork('all')).toBe(1);
      await until(
        () => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_bd_1'),
        'in-flight slot settled',
      );
      expect(functionOutputs(relay.upstreamEvents).find(o => o.callId === 'call_bd_1')?.payload).toMatchObject({
        ok: false,
        status: 'interrupted_after_dispatch',
      });

      // Now commit a new turn whose MAI transcript is delayed, receive response.done, then barge in BEFORE MAI completes -> cancelled_before_dispatch, 0 PI dispatch!
      await relay.commitTurn('item_barge_interrupt');
      const piCountBeforeDelayed = piInputs.length;
      relay.sendUpstream({
        type: 'response.done',
        response: {
          id: 'resp_barge_pre',
          status: 'completed',
          output: [
            { type: 'function_call', call_id: 'call_bp_1', name: VOICE_TOOL_ASK_JARVIS, arguments: JSON.stringify({ request: 'Delayed request' }) },
          ],
        },
      });
      await new Promise((r) => setTimeout(r, 25));
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_barge_new_speech' });
      await until(
        () => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_bp_1'),
        'pre-dispatch barge-in settled',
      );
      expect(functionOutputs(relay.upstreamEvents).find(o => o.callId === 'call_bp_1')?.payload).toMatchObject({
        ok: false,
        status: 'cancelled_before_dispatch',
      });
      expect(piInputs).toHaveLength(piCountBeforeDelayed);
      void firstGate;
      void releaseFirst;
    });

    it('rejects cancelled, stale-epoch, and late response.done BEFORE dispatch even after new speech starts (#2611 Finding 4)', async () => {
      const piInputs: string[] = [];
      const relay = await startRelay(
        storeFor('75201'),
        {
          async *stream(input) {
            piInputs.push(input.text);
            yield `Handled: ${input.text}`;
          },
        },
      );
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));

      // 1. Response created for turn A while MAI is delayed; owner barges in and starts turn B BEFORE late response.done arrives for turn A.
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_stale_a' });
      await relay.commitTurn('item_stale_a');
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_stale_a' } });

      // Owner barges in and begins turn B (advances interruptionEpoch and tombstones resp_stale_a).
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_fresh_b' });
      await relay.commitTurn('item_fresh_b');
      // Delayed MAI completion for stale turn A arrives after barge-in, followed by fresh turn B's completion.
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Stale turn A speech' });
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Turn B question' });

      // Late completed response.done for tombstoned resp_stale_a arrives AFTER turn B started -> must be ignored BEFORE dispatch and must NOT steal turn B's queue entry!
      relay.sendUpstream({
        type: 'response.done',
        response: {
          id: 'resp_stale_a',
          status: 'completed',
          output: [
            { type: 'function_call', call_id: 'call_stale_a', name: VOICE_TOOL_ASK_JARVIS, arguments: JSON.stringify({ request: 'Stale action from turn A' }) },
          ],
        },
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(piInputs).toHaveLength(0);
      expect(functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_stale_a')).toBe(false);

      // 2. Now turn B gets its own response.created + response.done -> dispatches cleanly for turn B!
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_fresh_b' } });
      relay.sendUpstream({
        type: 'response.done',
        response: {
          id: 'resp_fresh_b',
          status: 'completed',
          output: [
            { type: 'function_call', call_id: 'call_fresh_b', name: VOICE_TOOL_ASK_JARVIS, arguments: JSON.stringify({ request: 'Turn B question' }) },
          ],
        },
      });
      await until(
        () => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_fresh_b'),
        'turn B output sent',
      );
      expect(piInputs).toEqual(['Turn B question']);

      // 3. Explicit response.cancelled tombstones a response so a late response.done with the same ID is rejected before dispatch.
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_cancel_c' });
      await relay.commitTurn('item_cancel_c');
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Turn C cancelled' });
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_cancel_c' } });
      relay.sendUpstream({ type: 'response.cancelled', response: { id: 'resp_cancel_c' } });
      relay.sendUpstream({
        type: 'response.done',
        response: {
          id: 'resp_cancel_c',
          status: 'completed',
          output: [
            { type: 'function_call', call_id: 'call_cancel_c', name: VOICE_TOOL_ASK_JARVIS, arguments: JSON.stringify({ request: 'Should never run' }) },
          ],
        },
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(piInputs).toEqual(['Turn B question']);
      expect(functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_cancel_c')).toBe(false);
    });

    it('syncs late proactive context via mutable session.update without audio/voice, deduplicates unchanged revisions, and preserves owner Voice eligibility and credential-safety framing', async () => {
      let currentProactive: string | undefined;
      const listeners = new Set<() => Promise<void>>();
      const relay = await startRelay(
        storeFor('753'),
        { async *stream() { yield 'unused'; } },
        undefined,
        {
          proactiveConversationContext: {
            select: async () => true,
            read: async () => currentProactive,
            subscribe: (listener) => {
              listeners.add(listener);
              return () => { listeners.delete(listener); };
            },
          },
        },
      );

      const initialUpdate = sessionUpdates(relay.upstreamEvents)[0];
      expect(initialUpdate?.session.audio).toBeDefined();

      // Late proactive context arrives after connection -> mutable session.update carries instructions with owner eligibility + credential safety, NO audio field
      const beforeCount = sessionUpdates(relay.upstreamEvents).length;
      currentProactive = 'Flight SK123 delayed by 20 minutes and Totalkredit realkredit rate quote arrived.';
      await Promise.all([...listeners].map(listener => listener()));
      await until(() => sessionUpdates(relay.upstreamEvents).length > beforeCount, 'late proactive mutable update');
      const lateUpdate = sessionUpdates(relay.upstreamEvents).at(-1);
      expect(lateUpdate?.session.audio).toBeUndefined();
      expect(lateUpdate?.session.instructions).toContain('Flight SK123 delayed by 20 minutes and Totalkredit realkredit rate quote arrived.');
      expect(lateUpdate?.session.instructions).toContain(OWNER_CONTEXT_ALOUD);
      expect(lateUpdate?.session.instructions).toContain('without reciting credentials, tokens, passwords, or OTP/verification codes aloud');

      // Re-firing with the exact same proactive context does NOT send a duplicate session.update
      const countAfterFirst = sessionUpdates(relay.upstreamEvents).length;
      await Promise.all([...listeners].map(listener => listener()));
      await settle(liveSockets);
      expect(sessionUpdates(relay.upstreamEvents)).toHaveLength(countAfterFirst);

      // Clearing proactive context sends a mutable update removing it, still without audio field
      currentProactive = undefined;
      await Promise.all([...listeners].map(listener => listener()));
      await until(() => sessionUpdates(relay.upstreamEvents).length > countAfterFirst, 'cleared proactive mutable update');
      const clearedUpdate = sessionUpdates(relay.upstreamEvents).at(-1);
      expect(clearedUpdate?.session.audio).toBeUndefined();
      expect(clearedUpdate?.session.instructions).not.toContain('Flight SK123 delayed by 20 minutes');
    });

    it.each(['before', 'after'] as const)(
      'publishes only the newest proactive read when an older turn read finishes %s it', async order => {
        const reads: Array<{ current: string | undefined; resolve: (text: string) => void }> = [];
        const listeners = new Set<() => Promise<void>>();
        const inputs: ConversationAgentInput[] = [];
        const relay = await startRelay(storeFor(`754-${order}`), {
          async *stream(input) { inputs.push(input); yield 'Done.'; },
        }, undefined, {
          proactiveConversationContext: {
            select: async () => true,
            read: (_owner, _answerTo, current) => new Promise<string>(resolve => reads.push({ current, resolve })),
            subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
          },
        });
        const instructions = () => sessionUpdates(relay.upstreamEvents).map(update => update.session.instructions ?? '');
        const opened = () => { void Promise.all([...listeners].map(listener => listener())); };
        await until(() => reads.length === 1, 'startup read');
        reads[0]!.resolve('STARTUP-CONTEXT');
        relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
        relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_read' });
        await relay.commitTurn('item_read');
        relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Yes remove them' });
        relay.sendUpstream(completedToolResponse('call_read', VOICE_TOOL_ASK_JARVIS, { request: 'Yes remove them' }, 'resp_read'));
        await until(() => reads.length === 2, 'turn read');
        opened();
        opened(); // joins the newer read, which therefore reads once more
        await until(() => reads.length === 3, 'selection read');
        const finishTurnRead = async () => {
          reads[1]!.resolve('TURN-CONTEXT');
          await until(() => inputs.length === 1, 'PI turn');
          await settle(liveSockets);
        };
        if (order === 'before') {
          await finishTurnRead();
          expect(reads).toHaveLength(3); // the older read started no follow-up
        }
        reads[2]!.resolve('SELECTED-CONTEXT');
        await until(() => reads.length === 4, 'follow-up read');
        reads[3]!.resolve('FOLLOWED-CONTEXT');
        await until(() => instructions().at(-1)!.includes('FOLLOWED-CONTEXT'), 'follow-up published');
        if (order === 'after') await finishTurnRead();

        expect(inputs[0]!.proactiveContext).toBe('TURN-CONTEXT');
        expect(instructions().some(text => text.includes('TURN-CONTEXT'))).toBe(false);
        expect(instructions().at(-1)).toContain('FOLLOWED-CONTEXT');
        expect(reads.map(read => read.current)).toEqual([undefined, expect.any(String), undefined, undefined]);
      });
  });

  describe('MAI-Transcribe-2-Streaming voice transcription', () => {
    it('matches delayed id-less/independent MAI finals to owner turns in FIFO order across barge-in without cross-turn leaks, duplicates, or model paraphrase storage', async () => {
      const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
      const piInputs: ConversationAgentInput[] = [];
      const relay = await startRelay(
        storeFor('760', writes),
        {
          async *stream(input) {
            piInputs.push(input);
            yield `Handled: ${input.text}`;
          },
        },
      );

      // Realtime session.update omits input transcription (MAI alone owns transcription).
      const initialRealtimeUpdate = sessionUpdates(relay.upstreamEvents)[0];
      expect((initialRealtimeUpdate?.session.audio?.input as Record<string, unknown> | undefined)?.transcription).toBeUndefined();

      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));

      // Turn 1 committed before MAI returns; Dan immediately barges in with brief Turn 2 ("Yes") before Turn 1 finishes.
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'rt_turn_1' });
      await relay.commitTurn('rt_turn_1');

      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'rt_turn_2' });
      await relay.commitTurn('rt_turn_2');

      // Stray GA input_audio_transcription from Realtime socket is ignored (no dual ASR).
      relay.sendUpstream({
        type: 'conversation.item.input_audio_transcription.completed',
        item_id: 'rt_turn_1',
        transcript: 'Stale Realtime duplicate must be ignored',
      });
      await settle(liveSockets);
      expect(writes).toHaveLength(0);

      // MAI delivers id-less committed + independent-ID completed for Turn 1, then id-less completed for brief Turn 2.
      relay.sendMai({ type: 'input_audio_buffer.committed' });
      relay.sendMai({
        type: 'conversation.item.input_audio_transcription.completed',
        item_id: 'mai_unrelated_id_1',
        transcript: 'Book dinner at seven',
      });
      relay.sendMai({ type: 'input_audio_buffer.committed' });
      relay.sendMai({
        type: 'conversation.item.input_audio_transcription.completed',
        transcript: 'Yes',
      });
      await until(() => writes.length === 2, 'both FIFO owner turns persisted');

      expect(writes.map(w => `${w.role}:${w.text}`)).toEqual([
        'dan:Book dinner at seven',
        'dan:Yes',
      ]);
      const completedCaptions = relay.received.filter(e => e.type === 'jarvis.voice.input_transcript.completed');
      expect(completedCaptions.map(e => e.transcript)).toEqual(['Book dinner at seven', 'Yes']);
    });

    it('appends finalized MAI deltas verbatim and replaces provisional intermediate suffix without duplicating text', async () => {
      const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
      const relay = await startRelay(
        storeFor('761', writes),
        { async *stream() { yield 'unused'; } },
      );

      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'rt_inter_1' });
      relay.browser.send(JSON.stringify({
        type: 'jarvis.voice.input_audio.append',
        audio: Buffer.alloc(480, 9).toString('base64'),
      }));
      await until(() => relay.maiEvents.some(e => e.type === 'input_audio_buffer.append'), 'audio streamed to MAI');

      relay.sendMai({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_1', content_index: 0, delta: 'Jeg' });
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.intermediate', item_id: 'item_1', content_index: 0, intermediate: ' tænk' });
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.intermediate', item_id: 'item_1', content_index: 0, intermediate: ' tænker på' });
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.intermediate', item_id: 'item_1', content_index: 0, intermediate: '' });
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_1', content_index: 0, delta: ' tænker på' });
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_1', content_index: 0, delta: ' kaffe.' });

      await relay.commitTurn('rt_inter_1');
      relay.sendMai({ type: 'input_audio_buffer.committed' });
      relay.sendMai({
        type: 'conversation.item.input_audio_transcription.completed',
        transcript: 'Jeg tænker på kaffe.',
      });
      await until(() => writes.length === 1, 'intermediate + delta turn persisted once');

      const deltas = relay.received
        .filter(e => e.type === 'jarvis.voice.input_transcript.delta')
        .map(e => e.delta);
      expect(deltas).toEqual(['Jeg', ' tænker på', ' kaffe.']);
      expect(deltas.join('')).toBe('Jeg tænker på kaffe.');

      const intermediates = relay.received
        .filter(e => e.type === 'jarvis.voice.input_transcript.intermediate')
        .map(e => ({ finalized: e.finalized, intermediate: e.intermediate, transcript: e.transcript }));
      expect(intermediates).toEqual([
        { finalized: 'Jeg', intermediate: ' tænk', transcript: 'Jeg tænk' },
        { finalized: 'Jeg', intermediate: ' tænker på', transcript: 'Jeg tænker på' },
        { finalized: 'Jeg', intermediate: '', transcript: 'Jeg' },
      ]);

      expect(writes).toHaveLength(1);
      expect(writes[0]?.text).toBe('Jeg tænker på kaffe.');
    });

    it('waits when response.done requests ask_jarvis before MAI completes, then dispatches exactly one PI call with true owner words on timely completion', async () => {
      const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
      const piInputs: ConversationAgentInput[] = [];
      const relay = await startRelay(
        storeFor('761b', writes),
        {
          async *stream(input) {
            piInputs.push(input);
            yield 'You have two meetings after lunch.';
          },
        },
      );

      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'rt_race_1' });
      relay.browser.send(JSON.stringify({
        type: 'jarvis.voice.input_audio.append',
        audio: Buffer.alloc(480, 7).toString('base64'),
      }));
      await until(() => relay.maiEvents.some(e => e.type === 'input_audio_buffer.append'), 'audio streamed to MAI');

      // Documented MAI streaming frames arrive before commit, but completed has NOT arrived yet.
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_race_1', content_index: 0, delta: 'What is' });
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.intermediate', item_id: 'item_race_1', content_index: 0, intermediate: ' on my' });
      await relay.commitTurn('rt_race_1');

      // Realtime response.done requests ask_jarvis BEFORE MAI completed arrives -> no PI call or output yet.
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_race_1' } });
      relay.sendUpstream(completedToolResponse(
        'call_race_1',
        VOICE_TOOL_ASK_JARVIS,
        { request: 'Paraphrased calendar request from Realtime' },
        'resp_race_1',
      ));
      await settle(liveSockets);
      expect(piInputs).toHaveLength(0);
      expect(functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_race_1')).toBe(false);
      expect(writes).toHaveLength(0);

      // Timely id-less MAI committed + completed arrives -> exactly one PI call with true owner words.
      relay.sendMai({ type: 'input_audio_buffer.committed' });
      relay.sendMai({
        type: 'conversation.item.input_audio_transcription.completed',
        transcript: 'What is on my afternoon calendar?',
      });
      await until(
        () => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_race_1'),
        'delayed-final ask_jarvis completed after timely MAI transcript',
      );
      await settle(liveSockets);

      expect(piInputs).toHaveLength(1);
      expect(piInputs[0]?.text).toBe('What is on my afternoon calendar?');
      expect(writes.filter(w => w.role === 'dan')).toHaveLength(1);
      expect(writes[0]?.text).toBe('What is on my afternoon calendar?');
    });

    it('contains MAI provider errors without breaking direct GPT-Realtime speech and meters streamed MAI audio separately', async () => {
      const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
      const audioUsageRecords: Array<Record<string, unknown>> = [];
      const foundryUsageRecords: Array<Record<string, unknown>> = [];
      const piInputs: ConversationAgentInput[] = [];
      const relay = await startRelay(
        storeFor('762', writes),
        {
          async *stream(input) {
            piInputs.push(input);
            yield 'Checked.';
          },
        },
        undefined,
        {
          usageStore: {
            recordFoundryUsage: async (input: Record<string, unknown>) => { foundryUsageRecords.push(input); },
            recordAudioTranscriptionUsage: async (input: Record<string, unknown>) => { audioUsageRecords.push(input); },
          } as unknown as UsageStore,
        },
      );

      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      // Stream 0.5 seconds of PCM16 @ 24kHz (24000 bytes).
      const halfSecondPcm = Buffer.alloc(24_000, 3).toString('base64');
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'rt_err_1' });
      await relay.commitTurn('rt_err_1', halfSecondPcm);

      // MAI fails while an ask_jarvis call is waiting for transcription -> waiter unblocks cleanly without dispatching PI or storing model paraphrase.
      relay.sendUpstream(completedToolResponse('call_after_mai_err', VOICE_TOOL_ASK_JARVIS, { request: 'Model paraphrase only' }));
      relay.sendMai({ type: 'error', error: { message: 'Temporary MAI fault' } });
      await until(
        () => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_after_mai_err'),
        'tool call unblocked on MAI failure',
      );
      expect(functionOutputs(relay.upstreamEvents).find(o => o.callId === 'call_after_mai_err')?.payload).toMatchObject({
        ok: false,
        status: 'transcription_unavailable',
      });
      expect(piInputs).toHaveLength(0);
      // Model paraphrase must NOT be stored in SQL as Dan's words when MAI failed.
      expect(writes.filter(w => w.role === 'dan')).toHaveLength(0);

      // Direct GPT-Realtime speech still works normally with zero latency/routing disruption.
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_direct_after_mai' } });
      relay.sendUpstream({
        type: 'response.output_audio_transcript.done',
        response_id: 'resp_direct_after_mai',
        transcript: 'Still here Dan.',
      });
      relay.sendUpstream({
        type: 'response.done',
        response: { id: 'resp_direct_after_mai', status: 'completed', usage: { input_tokens: 80, output_tokens: 20 } },
      });
      await until(() => writes.some(w => w.role === 'jarvis'), 'direct reply persisted after MAI error');

      relay.browser.send(JSON.stringify({ type: 'jarvis.session.end' }));
      await until(() => relay.received.some(e => e.type === 'jarvis.session.ended'), 'session ended cleanly');

      expect(foundryUsageRecords).toEqual([
        expect.objectContaining({ role: 'voice', model: GPT_REALTIME_DEPLOYMENT }),
      ]);
      expect(audioUsageRecords).toHaveLength(1);
      expect(audioUsageRecords[0]).toMatchObject({
        model: MAI_TRANSCRIBE_DEPLOYMENT,
      });
      expect(Number(audioUsageRecords[0]?.audioSeconds)).toBeCloseTo(0.5, 4);
    });

    it('never executes PI/control or persists partial words when MAI fails after partial deltas, while preserving completed turns and direct speech', async () => {
      const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
      const piInputs: ConversationAgentInput[] = [];
      const reflexSpy = vi.fn();
      const relay = await startRelay(
        storeFor('763', writes),
        {
          async *stream(input) {
            piInputs.push(input);
            yield 'Should not run on failed partial words.';
          },
        },
        undefined,
        { reflexClassifier: { classify: reflexSpy } as unknown as ReflexClassifier },
      );

      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));

      // Turn 1: genuinely completed turn + direct response is preserved and persisted.
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'rt_good_1' });
      await relay.commitTurn('rt_good_1');
      relay.sendMai({
        type: 'conversation.item.input_audio_transcription.completed',
        transcript: 'Good morning',
      });
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_good_1' } });
      relay.sendUpstream({
        type: 'response.output_audio_transcript.done',
        response_id: 'resp_good_1',
        transcript: 'Morning Dan.',
      });
      relay.sendUpstream({
        type: 'response.done',
        response: { id: 'resp_good_1', status: 'completed', usage: { input_tokens: 40, output_tokens: 10 } },
      });
      await until(() => writes.length === 2, 'completed turn 1 and reply persisted');

      // Turn 2: partial MAI delta arrives before commit, ask_jarvis waits, then MAI errors -> waiter wakes promptly,
      // partial text is NOT sent to PI/control, NOT emitted as completed caption, and NOT persisted on session end.
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'rt_partial_fail' });
      relay.browser.send(JSON.stringify({
        type: 'jarvis.voice.input_audio.append',
        audio: Buffer.alloc(480, 5).toString('base64'),
      }));
      await until(() => relay.maiEvents.filter(e => e.type === 'input_audio_buffer.append').length >= 2, 'turn 2 audio');
      relay.sendMai({
        type: 'conversation.item.input_audio_transcription.delta',
        delta: 'Delete all my',
      });
      await relay.commitTurn('rt_partial_fail');
      relay.sendUpstream(completedToolResponse('call_partial_fail', VOICE_TOOL_ASK_JARVIS, { request: 'Delete all my notes' }));
      relay.sendMai({ type: 'error', error: { message: 'MAI stream failed mid-turn' } });

      await until(
        () => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_partial_fail'),
        'waiter unblocked promptly on MAI failure',
      );
      expect(functionOutputs(relay.upstreamEvents).find(o => o.callId === 'call_partial_fail')?.payload).toMatchObject({
        ok: false,
        status: 'transcription_unavailable',
      });
      expect(piInputs).toHaveLength(0);
      expect(reflexSpy).not.toHaveBeenCalled();
      const completedCaptions = relay.received.filter(e => e.type === 'jarvis.voice.input_transcript.completed');
      expect(completedCaptions.map(e => e.transcript)).toEqual(['Good morning']);

      // Direct Realtime speech still works after MAI failure.
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_direct_ok' } });
      relay.sendUpstream({
        type: 'response.output_audio_transcript.done',
        response_id: 'resp_direct_ok',
        transcript: 'Could you repeat that?',
      });
      relay.sendUpstream({
        type: 'response.done',
        response: { id: 'resp_direct_ok', status: 'completed', usage: { input_tokens: 50, output_tokens: 15 } },
      });
      await until(() => writes.some(w => w.role === 'jarvis'), 'direct reply persisted');

      relay.browser.send(JSON.stringify({ type: 'jarvis.session.end' }));
      await until(() => relay.received.some(e => e.type === 'jarvis.session.ended'), 'session ended');

      expect(writes.map(w => `${w.role}:${w.text}`)).toEqual([
        'dan:Good morning',
        'jarvis:Morning Dan.',
        'jarvis:Could you repeat that?',
      ]);
    });

    describe('MAI sidecar startup failures and final-only dispatch (#2611)', () => {
      const failureLogs = (logs: string[]) => logs
        .map(line => JSON.parse(line) as Record<string, unknown>)
        .filter(record => record.msg === 'voice.mai_transcription_failed');
      const summaryLogs = (logs: string[]) => logs
        .map(line => JSON.parse(line) as Record<string, unknown>)
        .filter(record => record.msg === 'voice.mai_session_summary');
      const waitLogs = (logs: string[]) => logs
        .map(line => JSON.parse(line) as Record<string, unknown>)
        .filter(record => record.msg === 'voice.mai_wait_outcome');

      async function rejectingMaiServer(statusLine: string) {
        const server = createHttpServer();
        server.on('upgrade', (_request, socket) => {
          socket.end(`HTTP/1.1 ${statusLine}\r\nContent-Length: 0\r\n\r\n`);
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        cleanups.push(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
        return `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
      }

      it('reports a safe numeric handshake failure, says so once, and never dispatches or claims action when MAI is down before any audio', async () => {
        const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
        const piInputs: ConversationAgentInput[] = [];
        const logs: string[] = [];
        const rejectingUrl = await rejectingMaiServer('404 Not Found');
        const relay = await startRelay(
          storeFor('2611a', writes),
          { async *stream(input) { piInputs.push(input); yield 'must not run'; } },
          logs,
          { connectTranscription: () => new WebSocket(rejectingUrl) },
        );

        await until(() => failureLogs(logs).length === 1, 'registered MAI failure log');
        const [failure] = failureLogs(logs);
        expect(failure).toMatchObject({
          stage: 'connect', cause: 'mai_handshake_rejected', httpStatus: 404, attempts: 1,
          sessionCreated: false, sessionUpdated: false, audioSent: false, appendsSent: 0, commitsSent: 0,
        });
        expect(JSON.stringify(failure)).not.toMatch(/token|Bearer|Not Found/i);

        // The notice is spoken exactly once, in the Realtime session that stays alive.
        await until(
          () => relay.upstreamEvents.some(e => e.type === 'response.create'),
          'one-time unavailability notice',
        );
        const notices = relay.upstreamEvents.filter(e => e.type === 'response.create');
        expect(notices).toHaveLength(1);
        expect(JSON.stringify(notices[0])).toContain("Speech recognition isn't available");
        // Danish owners hear it in Danish, and no claim covers an earlier or in-flight command.
        expect(JSON.stringify(notices[0])).toContain('Talegenkendelsen er ikke tilgængelig');
        expect(JSON.stringify(notices[0])).not.toMatch(/nothing was changed|ingenting er ændret/i);

        // Dan's speech reaches Realtime, the model asks for ask_jarvis, and nothing runs without a real final.
        relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
        relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'rt_down_1' });
        relay.sendUpstream({ type: 'input_audio_buffer.committed', item_id: 'rt_down_1' });
        relay.sendUpstream(completedToolResponse('call_down_1', VOICE_TOOL_ASK_JARVIS, { request: 'Cancel my meeting' }));
        await until(
          () => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_down_1'),
          'truthful unavailable tool output',
        );
        expect(functionOutputs(relay.upstreamEvents).find(o => o.callId === 'call_down_1')?.payload).toMatchObject({
          ok: false, status: 'transcription_unavailable', unavailable: true, doNotRetry: true, actionTaken: false,
        });
        expect(piInputs).toHaveLength(0);
        expect(writes.filter(w => w.role === 'dan')).toHaveLength(0);
        expect(relay.received.some(e => e.type === 'jarvis.session.failed')).toBe(false);
        expect(relay.received.some(e => e.type === 'jarvis.voice.input_transcript.completed')).toBe(false);

        // The closing summary keeps the real startup position and zero dispatches, without content.
        relay.browser.close();
        await until(() => summaryLogs(logs).length === 1, 'MAI session summary');
        expect(summaryLogs(logs)[0]).toMatchObject({
          stage: 'connect', cause: 'mai_handshake_rejected', httpStatus: 404, attempts: 1,
          groupsBound: 1, groupsFinalized: 0, dispatches: 0, language: 'en',
        });
        expect(JSON.stringify(summaryLogs(logs)[0])).not.toMatch(/Cancel my meeting|token|Bearer|Not Found|ws:/i);
      });

      async function configureRejectingMaiServer(errorFrame: Record<string, unknown>, received: Array<Record<string, unknown>>) {
        const server = new WebSocketServer({ port: 0 });
        server.on('connection', (socket) => {
          socket.send(JSON.stringify({ type: 'session.created', session: { id: 'sess_mai_cfg' } }));
          socket.on('message', (data) => {
            const frame = JSON.parse(data.toString()) as Record<string, unknown>;
            received.push(frame);
            if (frame.type === 'session.update') socket.send(JSON.stringify(errorFrame));
          });
        });
        cleanups.push(() => new Promise<void>(resolve => {
          for (const client of server.clients) client.terminate();
          server.close(() => resolve());
        }));
        return `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
      }

      it('logs a bounded class for a MAI configure error without the provider message, sends the minimal session.update once and never retries', async () => {
        const logs: string[] = [];
        const received: Array<Record<string, unknown>> = [];
        const url = await configureRejectingMaiServer({
          type: 'error',
          event_id: 'evt_provider_9f3a',
          error: {
            type: 'invalid_request_error',
            code: 'unknown_parameter',
            param: 'session.audio.input.noise_reduction',
            status: 400,
            message: 'Dan said delete my notes; token Bearer abc',
          },
        }, received);
        const relay = await startRelay(
          storeFor('2611cfg'),
          { async *stream() { yield 'must not run'; } },
          logs,
          { connectTranscription: () => new WebSocket(url) },
        );

        await until(() => failureLogs(logs).length === 1, 'MAI configure failure log');
        const [failure] = failureLogs(logs);
        expect(failure).toMatchObject({
          stage: 'configure', cause: 'mai_server_error', attempts: 1, sessionCreated: true, sessionUpdated: false,
          audioSent: false, appendsSent: 0, commitsSent: 0, retryable: false,
          providerErrorType: 'invalid_request_error', providerErrorCode: 'unknown_parameter',
          providerErrorParam: 'session.audio.input.noise_reduction', providerErrorStatus: '400',
        });
        expect(JSON.stringify(failure)).not.toMatch(/delete my notes|Bearer|evt_provider|token/i);
        expect(received.filter(frame => frame.type === 'session.update')).toHaveLength(1);
        expect(relay.received.some(e => e.type === 'jarvis.session.failed')).toBe(false);
      });

      it('does not dispatch when MAI is healthy but never delivers an owner final, even with a model paraphrase', async () => {
        const piInputs: ConversationAgentInput[] = [];
        const logs: string[] = [];
        const relay = await startRelay(
          storeFor('2611b'),
          { async *stream(input) { piInputs.push(input); yield 'must not run'; } },
          logs,
        );
        relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
        relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'rt_nofinal_1' });
        await relay.commitTurn('rt_nofinal_1');
        relay.sendMai({ type: 'input_audio_buffer.committed' });
        // A partial delta is never an owner final.
        relay.sendMai({ type: 'conversation.item.input_audio_transcription.delta', delta: 'Delete everything' });
        relay.sendUpstream(completedToolResponse('call_nofinal_1', VOICE_TOOL_ASK_JARVIS, { request: 'Delete everything' }));
        await until(
          () => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_nofinal_1'),
          'timed-out tool output',
        );
        expect(functionOutputs(relay.upstreamEvents).find(o => o.callId === 'call_nofinal_1')?.payload).toMatchObject({
          ok: false, status: 'transcription_unavailable',
        });
        expect(piInputs).toHaveLength(0);
        expect(failureLogs(logs)).toHaveLength(0);

        // A healthy socket with no final is still diagnosable, content-free, and counts no dispatch.
        expect(waitLogs(logs)).toHaveLength(1);
        expect(waitLogs(logs)[0]).toMatchObject({
          stage: 'ready', waitOutcome: 'timeout', groupFinalized: false, groupFailed: false,
          commitsSent: 1, finalsReceived: 0, groupsBound: 1, toolWaits: 1, dispatches: 0, language: 'en',
        });
        expect(waitLogs(logs)[0]!.waitMs).toBeGreaterThanOrEqual(1_000);
        expect(JSON.stringify(waitLogs(logs)[0])).not.toMatch(/Delete everything|token|Bearer|ws:/i);
      });

      it('dispatches exactly once per owner final over the 24 kHz path and binds each tool call to its own turn', async () => {
        const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
        const piInputs: ConversationAgentInput[] = [];
        const logs: string[] = [];
        const relay = await startRelay(
          storeFor('2611c', writes),
          { async *stream(input) { piInputs.push(input); yield `Done: ${input.text}`; } },
          logs,
        );
        relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));

        const halfSecond24k = Buffer.alloc(24_000, 3).toString('base64');
        relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'rt_ok_1' });
        await relay.commitTurn('rt_ok_1', halfSecond24k);
        expect(relay.maiEvents.find(e => e.type === 'input_audio_buffer.append')).toMatchObject({ audio: halfSecond24k });
        relay.sendMai({ type: 'input_audio_buffer.committed' });
        relay.sendMai({
          type: 'conversation.item.input_audio_transcription.completed',
          transcript: 'Move my dentist to Friday',
        });
        relay.sendUpstream({ type: 'response.created', response: { id: 'resp_ok_1' } });
        relay.sendUpstream(completedToolResponse('call_ok_1', VOICE_TOOL_ASK_JARVIS, { request: 'paraphrase one' }, 'resp_ok_1'));
        await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_ok_1'), 'first dispatch output');

        relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'rt_ok_2' });
        await relay.commitTurn('rt_ok_2', halfSecond24k);
        relay.sendMai({ type: 'input_audio_buffer.committed' });
        relay.sendMai({
          type: 'conversation.item.input_audio_transcription.completed',
          transcript: 'And remind me at five',
        });
        relay.sendUpstream({ type: 'response.created', response: { id: 'resp_ok_2' } });
        relay.sendUpstream(completedToolResponse('call_ok_2', VOICE_TOOL_ASK_JARVIS, { request: 'paraphrase two' }, 'resp_ok_2'));
        await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_ok_2'), 'second dispatch output');

        expect(piInputs.map(input => input.text)).toEqual(['Move my dentist to Friday', 'And remind me at five']);
        expect(writes.filter(w => w.role === 'dan').map(w => w.text))
          .toEqual(['Move my dentist to Friday', 'And remind me at five']);
        expect(JSON.stringify(piInputs)).not.toContain('paraphrase');

        // Dispatches are counted at the real invocation, once per final, and a healthy wait emits no outcome warning.
        relay.browser.close();
        await until(() => summaryLogs(logs).length === 1, 'MAI session summary');
        expect(summaryLogs(logs)[0]).toMatchObject({ groupsFinalized: 2, toolWaits: 2, dispatches: 2 });
        expect(waitLogs(logs)).toHaveLength(0);
      });
    });

    it('reports explicit uncertainEffect/doNotRetry on Voice control_windows post-dispatch failure instead of returning empty', async () => {
      let decisionFetchCalls = 0;
      const reflexClassifier = createJevReflexClassifier(
        async () => ({ provider: 'jev', endpoint: 'https://jev.invalid/decide', model: 'jev-test', token: 'tok' }),
        (async (_url: unknown, init?: RequestInit) => {
          decisionFetchCalls += 1;
          const body = JSON.parse(String(init?.body)) as { questions: Record<string, { type: string; criteria?: Record<string, string> }> };
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(body.questions)) {
            if (q.type === 'noul') {
              answers[key] = { type: 'noul', noul: key === 'win_app_single_action' ? 0.99 : 0.02 };
            } else if (q.criteria) {
              const fallback = 'none' in q.criteria ? 'none' : Object.keys(q.criteria)[0]!;
              answers[key] = { type: 'choice', choice: fallback, confidence: 0.95 };
            }
          }
          Object.assign(answers, {
            addressed: { type: 'noul', noul: 0.99 },
            intent: { type: 'choice', choice: 'action', confidence: 0.99 },
            target: { type: 'choice', choice: 'main_agent', confidence: 0.96 },
            whole_request: { type: 'noul', noul: 0.99 },
            win_app_route: { type: 'choice', choice: 'control', confidence: 0.99 },
            win_app_control_action: { type: 'choice', choice: 'enable', confidence: 0.99 },
            win_app_control_target: { type: 'choice', choice: 't_0', confidence: 0.99 },
          });
          return new Response(JSON.stringify({ answers }), { status: 200, headers: { 'content-type': 'application/json' } });
        }) as typeof fetch,
      );

      const piInputs: ConversationAgentInput[] = [];
      const relay = await startRelay(
        storeFor('764'),
        { async *stream(input) { piInputs.push(input); yield 'unused'; } },
        undefined,
        {
          reflexClassifier,
          toolCallStore: { record: async () => undefined } as unknown as ToolCallStore,
          modules: [{ id: 'workspace-v2-fail', tools: [workspaceCommandTool], registerRoutes: async () => {} }],
        },
      );

      const lease = crypto.randomUUID();
      const workspaceCommandsSent: WorkspaceCommand[] = [];
      const connection = relay.broker.connect(
        relay.owner,
        (event, data) => {
          if (event === 'workspace-command' && 'command' in data) {
            workspaceCommandsSent.push(data.command as WorkspaceCommand);
            // Disconnect immediately after receiving the dispatched command to simulate post-dispatch unknown outcome.
            setImmediate(() => connection.close());
          }
          return true;
        },
        false,
        lease,
      );
      relay.broker.updateSnapshot(relay.owner, connection.sessionId, {
        device: { kind: 'desktop' },
        view: { page: 'settings' },
        windows: [{ viewId: 'main', title: 'Settings', state: 'open' }],
        contextPanelOpen: false,
        controlContext: {
          version: 2,
          revision: 'rev-fail-1',
          surface: 'settings',
          targets: [{ ref: 'dark_mode', label: 'Dark mode', actions: ['enable', 'disable'], checked: false }],
          recent: [],
        },
      } as WorkspaceSnapshot, lease);

      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      relay.browser.send(JSON.stringify({
        type: 'jarvis.voice.input_audio.append',
        audio: 'AAE=',
        windowsOrigin: { sessionId: connection.sessionId, surface: 'desktop' },
      }));
      await until(() => relay.upstreamEvents.some(e => e.type === 'input_audio_buffer.append'), 'voice audio forwarded');

      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_post_dispatch_fail' });
      await relay.commitTurn('item_post_dispatch_fail');
      relay.sendMai({
        type: 'conversation.item.input_audio_transcription.completed',
        transcript: 'Turn on Dark mode',
      });
      relay.sendUpstream(completedToolResponse('call_post_dispatch_fail', VOICE_TOOL_CONTROL_WINDOWS, { request: 'Turn on Dark mode' }));
      await until(
        () => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_post_dispatch_fail'),
        'post-dispatch failure output settled',
      );

      expect(decisionFetchCalls).toBe(1);
      expect(workspaceCommandsSent).toHaveLength(1);
      expect(piInputs).toHaveLength(0);
      expect(functionOutputs(relay.upstreamEvents).find(o => o.callId === 'call_post_dispatch_fail')?.payload).toMatchObject({
        ok: false,
        status: 'unverified',
        uncertainEffect: true,
        outcomeUnknown: true,
        doNotRetry: true,
      });
    });
  });

  // The scope header names the surface Dan is using, never authority over another device (#2611).
  describe.each([
    { mode: 'unbound', desktops: 1, bound: false },
    { mode: 'unbound with two desktops listing the same window', desktops: 2, bound: false },
    { mode: 'bound with two desktops listing the same window', desktops: 2, bound: true },
  ] as const)('Windows-scoped Voice turn: $mode', ({ desktops, bound }) => {
    it(bound ? 'acts only on the originating desktop' : 'sends no implicit workspace command to any device', async () => {
      const piAuth = createPiAuth(config.auth.tenantId, 'C'.repeat(43));
      const frames: Array<WorkspaceCommand & { device?: string }> = [];
      const results: Array<Record<string, unknown>> = [];
      let seq = 0;
      const store = {
        ...storeFor('781'),
        addMessage: async (input: { sessionId: string; role: string; text: string; model: string | null }) => {
          seq += 1;
          return { id: String(7_810_000 + seq + (bound ? 100 : 0) + desktops * 10), sessionId: input.sessionId, role: input.role,
            text: input.text, model: input.model, at: new Date() } as ConversationMessage;
        },
      } as unknown as ConversationStore;
      const call = async (name: string, messageId: string, payload: Record<string, unknown>) => {
        const res = await relay.app.inject({
          method: 'POST',
          url: `/tools/${name}`,
          headers: { authorization: `Bearer ${piAuth.dispatch.token}`, 'x-jarvis-pi': 'turn', 'x-jarvis-pi-channel': 'voice', 'x-jarvis-message-id': messageId },
          payload,
        });
        return res.json() as Record<string, unknown>;
      };
      const relay = await startRelay(store, {
        async *stream(input) {
          results.push(await call('workspace_command', input.messageId, { commandId: 'close-forecast', operation: 'close', viewId: 'forecast-2' }));
          results.push(await call('workspace_command', input.messageId, { commandId: 'go-home', operation: 'navigate', page: 'home' }));
          yield 'Done.';
        },
      }, undefined, {
        piAuth,
        modules: [coreModule],
        headers: { 'x-jarvis-voice-scope': 'windows' },
        toolCallStore: { record: async () => undefined } as unknown as ToolCallStore,
        reflexClassifier: { classify: async () => null },
      });
      const lease = crypto.randomUUID();
      const connections = Array.from({ length: desktops }, (_, index) => {
        const device = index === 0 ? 'first' : 'second';
        const leaseId = index === 0 ? lease : crypto.randomUUID();
        const connection = relay.broker.connect(relay.owner, (event, data) => {
          if (event === 'workspace-command' && 'command' in data) {
            frames.push({ ...(data.command as WorkspaceCommand), device });
            setImmediate(() => relay.broker.acknowledge(relay.owner, connection.sessionId, (data.command as WorkspaceCommand).commandId, true));
          }
          return true;
        }, false, leaseId);
        relay.broker.updateSnapshot(relay.owner, connection.sessionId, {
          device: { kind: 'desktop' },
          windows: [{ viewId: 'forecast-2', title: 'Hourly', state: 'open', front: true }],
          contextPanelOpen: false,
          view: { page: 'notes', focusedViewId: 'forecast-2' },
        } as WorkspaceSnapshot, leaseId);
        return connection;
      });

      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      relay.browser.send(JSON.stringify({
        type: 'jarvis.voice.input_audio.append',
        audio: 'AAE=',
        ...(bound ? { windowsOrigin: { sessionId: connections[0]!.sessionId, surface: 'desktop' } } : {}),
      }));
      await until(() => relay.upstreamEvents.some(e => e.type === 'input_audio_buffer.append'), 'first audio');
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_scope' });
      await relay.commitTurn('item_scope');
      relay.sendUpstream(completedToolResponse('scope1', VOICE_TOOL_ASK_JARVIS, { request: 'Close it again' }));
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Close it again' });
      await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'scope1'), 'PI turn output');

      expect(results).toHaveLength(2);
      if (bound) {
        expect(frames.map(f => [f.device, f.operation])).toEqual([['first', 'close'], ['first', 'navigate']]);
        expect(results.map(r => r.outcome)).toEqual(['ok', 'ok']);
      } else {
        expect(frames).toEqual([]);
        expect(results.map(r => r.outcome)).toEqual(['refused', 'refused']);
        expect(results[0]!.result.refused ?? results[0]!.confirmation ?? JSON.stringify(results[0])).toMatch(/could not be identified/u);
      }
    });
  });
});

// An iPhone Voice turn whose phone cannot be matched has no display to use. It never falls back to another device.
describe('iPhone-scoped Voice turn without a matchable phone session', () => {
  const artifactId = '3b6f0a52-8c1d-4e5a-9f0b-2a6d9e4b1c07';
  const page = '<!doctype html><html><head><title>Report</title></head><body><p>Hi</p></body></html>';
  const artifacts = {
    create: async () => ({ id: artifactId, kind: 'html', title: 'Report', html: page, sources: [], createdAt: '2026-11-18T09:30:00.000Z', pinned: false, version: 1 }),
    update: async () => ({ id: artifactId, kind: 'html', title: 'Report', html: page, sources: [], createdAt: '2026-11-18T09:30:00.000Z', pinned: false, version: 2 }),
  };
  const tools = [
    { name: 'create_html_view', payload: { title: 'Report', html: page, sources: [] } },
    { name: 'update_html_view', payload: { artifactId, html: page } },
  ] as const;

  async function run(options: { scope: 'iphone' | 'shared'; tool: typeof tools[number]; connect: Array<'phone' | 'desktop' | 'windows'>; typed?: boolean }) {
    const piAuth = createPiAuth(config.auth.tenantId, 'D'.repeat(43));
    holdCreates = options.typed === true;
    const frames: Array<{ device: string; operation: string }> = [];
    let result: Record<string, unknown> | undefined;
    let seq = 0;
    const store = {
      ...storeFor('782'),
      saveVoiceWindow: async () => true,
      addMessage: async (input: { sessionId: string; role: string; text: string; model: string | null }) => {
        seq += 1;
        return { id: String(7_820_000 + seq), sessionId: input.sessionId, role: input.role, text: input.text, model: input.model, at: new Date() } as ConversationMessage;
      },
    } as unknown as ConversationStore;
    const relay = await startRelay(store, {
      async *stream(input) {
        const res = await relay.app.inject({
          method: 'POST',
          url: `/tools/${options.tool.name}`,
          headers: { authorization: `Bearer ${piAuth.dispatch.token}`, 'x-jarvis-pi': 'turn', 'x-jarvis-pi-channel': 'voice', 'x-jarvis-message-id': input.messageId },
          payload: options.tool.payload,
        });
        result = res.json() as Record<string, unknown>;
        yield 'Done.';
      },
    }, undefined, {
      piAuth,
      modules: [coreModule, createHtmlViewModule(artifacts as never)],
      headers: { 'x-jarvis-voice-scope': options.scope },
      toolCallStore: { record: async () => undefined } as unknown as ToolCallStore,
      reflexClassifier: { classify: async () => null },
    });
    for (const kind of options.connect) {
      const connection = relay.broker.connect(relay.owner, (event, data) => {
        if (event === 'workspace-command' && 'command' in data) {
          frames.push({ device: kind, operation: (data.command as WorkspaceCommand).operation });
          setImmediate(() => relay.broker.acknowledge(relay.owner, connection.sessionId, (data.command as WorkspaceCommand).commandId, true));
        }
        return true;
      }, false, kind === 'windows' ? crypto.randomUUID() : undefined);
      relay.broker.updateSnapshot(relay.owner, connection.sessionId, {
        device: { kind: kind === 'phone' ? 'phone' : 'desktop' }, windows: [], contextPanelOpen: false,
      } as WorkspaceSnapshot);
    }
    if (options.typed) {
      relay.browser.send(JSON.stringify({ type: 'jarvis.voice.input_text', clientMessageId: crypto.randomUUID(), text: 'Show me a report' }));
      await until(() => relay.received.some(e => e.type === 'jarvis.voice.input_text.receipt'), 'typed receipt');
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_tool' } });
    } else {
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      relay.browser.send(JSON.stringify({ type: 'jarvis.voice.input_audio.append', audio: 'AAE=' }));
      await until(() => relay.upstreamEvents.some(e => e.type === 'input_audio_buffer.append'), 'first audio');
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_phone' });
      await relay.commitTurn('item_phone');
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Show me a report' });
    }
    relay.sendUpstream(completedToolResponse('phone1', VOICE_TOOL_ASK_JARVIS, { request: 'Show me a report' }, options.typed ? 'resp_tool' : undefined));
    await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'phone1'), 'PI turn output');
    return { frames, result: result! };
  }

  describe.each(tools)('$name', (tool) => {
    it.each([
      { connect: ['phone'], label: 'only another phone' },
      { connect: ['desktop'], label: 'only a desktop' },
      { connect: ['windows', 'phone'], label: 'a Windows app and another phone' },
    ] as const)('shows nothing anywhere and claims no delivery with $label connected', async ({ connect }) => {
      const { frames, result } = await run({ scope: 'iphone', tool, connect: [...connect] });
      expect(frames).toEqual([]);
      expect(result.outcome).not.toBe('ok');
      expect(JSON.stringify(result)).toMatch(/iPhone that asked|saved, but the (active workspace could not display it|existing workspace window could not be updated)/u);
      expect(JSON.stringify(result)).not.toMatch(/opened in the (sandboxed )?workspace|updated in the existing workspace window/u);
    });

    it('does the same for a typed turn', async () => {
      const { frames, result } = await run({ scope: 'iphone', tool, connect: ['phone', 'desktop'], typed: true });
      expect(frames).toEqual([]);
      expect(result.outcome).not.toBe('ok');
    });

    it('leaves a shared (browser) Voice turn on the active workspace', async () => {
      const { frames, result } = await run({ scope: 'shared', tool, connect: ['phone'] });
      expect(result.outcome).toBe('ok');
      expect(frames.length).toBeGreaterThan(0);
    });
  });
});

describe('Windows Voice typed input in the live Realtime conversation', () => {
  beforeEach(() => { holdCreates = true; });
  afterEach(() => { holdCreates = false; });
  const inputTextId = () => crypto.randomUUID();
  const windowsHeaders = { 'x-jarvis-voice-scope': 'windows' };
  const iphoneHeaders = { 'x-jarvis-voice-scope': 'iphone' };
  const receipts = (relay: Awaited<ReturnType<typeof startRelay>>) =>
    relay.received.filter(e => e.type === 'jarvis.voice.input_text.receipt');
  const typedItems = (relay: Awaited<ReturnType<typeof startRelay>>) =>
    relay.upstreamEvents.filter(e => e.type === 'conversation.item.create' &&
      (e.item as { type?: string } | undefined)?.type === 'message');
  const responseCreates = (relay: Awaited<ReturnType<typeof startRelay>>) =>
    relay.upstreamEvents.filter(e => e.type === 'response.create');
  const sendTyped = (relay: Awaited<ReturnType<typeof startRelay>>, clientMessageId: string, text: string) =>
    relay.browser.send(JSON.stringify({ type: 'jarvis.voice.input_text', clientMessageId, text }));
  const speakReply = (relay: Awaited<ReturnType<typeof startRelay>>, id: string, transcript: string) => {
    relay.sendUpstream({ type: 'response.created', response: { id } });
    relay.sendUpstream({
      type: 'response.output_audio.delta',
      response_id: id,
      delta: Buffer.alloc(64, 3).toString('base64'),
    });
    relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: id, transcript });
    relay.sendUpstream({ type: 'response.done', response: { id, status: 'completed' } });
  };
  const speakTurn = async (relay: Awaited<ReturnType<typeof startRelay>>, itemId: string, transcript: string) => {
    relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: itemId });
    await relay.commitTurn(itemId);
    relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript });
  };

  it('Windows and iPhone Voice advertise and accept typed input; other scopes keep the unsupported-event close', async () => {
    const windows = await startRelay(storeFor('740'), { async *stream() { yield 'unused'; } }, undefined, { headers: windowsHeaders });
    expect(windows.received.filter(e => e.type === 'jarvis.voice.input_text.ready')).toEqual([
      { type: 'jarvis.voice.input_text.ready', maxChars: 4000, interruptResponse: true, acceptsMicrophoneSuspended: true },
    ]);
    const iphone = await startRelay(storeFor('741'), { async *stream() { yield 'unused'; } }, undefined, { headers: iphoneHeaders });
    expect(iphone.received.filter(e => e.type === 'jarvis.voice.input_text.ready')).toEqual([
      { type: 'jarvis.voice.input_text.ready', maxChars: 4000, interruptResponse: true, acceptsMicrophoneSuspended: true },
    ]);
    const shared = await startRelay(storeFor('741'), { async *stream() { yield 'unused'; } });
    expect(shared.received.some(e => e.type === 'jarvis.voice.input_text.ready')).toBe(false);
    const closed = new Promise<number>(resolve => shared.browser.once('close', code => resolve(code)));
    sendTyped(shared, inputTextId(), 'Hello');
    expect(await closed).toBe(1008);
    expect(typedItems(shared)).toEqual([]);

    const home = await startRelay(storeFor('742'), { async *stream() { yield 'unused'; } }, undefined, {
      headers: { ...windowsHeaders, 'x-jarvis-home-briefing': '1' },
    });
    expect(home.received.some(e => e.type === 'jarvis.voice.input_text.ready')).toBe(false);
    const id = inputTextId();
    sendTyped(home, id, 'Hello');
    await until(() => receipts(home).length === 1, 'home briefing receipt');
    expect(receipts(home)[0]).toEqual({
      type: 'jarvis.voice.input_text.receipt', clientMessageId: id, status: 'rejected', reason: 'unavailable',
    });
    expect(typedItems(home)).toEqual([]);
  });

  describe('iPhone scope', () => {
    const iphoneRelay = (id: string, extra: Parameters<typeof startRelay>[3] = {}, writes?: Array<{ id: string; role: string; text: string; model: string | null }>, logs?: string[]) =>
      startRelay(storeFor(id, writes), { async *stream() { yield 'unused'; } }, logs, { headers: iphoneHeaders, ...extra });

    it('takes typed text with the mic muted as one item, one reply and one saved turn, then logs the scope without the text', async () => {
      const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
      const logs: string[] = [];
      const relay = await iphoneRelay('760', {}, writes, logs);
      const id = inputTextId();
      sendTyped(relay, id, 'Typed on the phone');
      await until(() => receipts(relay).length === 1, 'typed receipt');
      expect(receipts(relay)[0]).toMatchObject({ clientMessageId: id, status: 'accepted' });
      expect(typedItems(relay)).toHaveLength(1);
      expect(responseCreates(relay)).toHaveLength(1);
      sendTyped(relay, id, 'Typed on the phone');
      await until(() => receipts(relay).length === 2, 'duplicate receipt');
      expect(receipts(relay)[1]).toEqual(receipts(relay)[0]);
      expect(typedItems(relay)).toHaveLength(1);
      speakReply(relay, 'resp_phone', 'Noted.');
      await until(() => writes.length === 2, 'turn and reply saved');
      expect(writes.map(w => `${w.role}:${w.text}`)).toEqual(['dan:Typed on the phone', 'jarvis:Noted.']);
      const typedLog = logs.join('').split('\n').filter(line => line.includes('voice.typed_input'));
      expect(typedLog.some(line => line.includes('"scope":"iphone"'))).toBe(true);
      expect(logs.join('')).not.toContain('Typed on the phone');
    });

    it('stops an active spoken reply when interruptResponse is on and answers busy when it is off', async () => {
      const on = await iphoneRelay('761', { interruptResponse: true });
      on.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      await speakTurn(on, 'item_talk', 'Tell me the news');
      on.sendUpstream({ type: 'response.created', response: { id: 'resp_news' } });
      on.sendUpstream({
        type: 'response.output_audio.delta', response_id: 'resp_news', delta: Buffer.alloc(64, 2).toString('base64'),
      });
      await until(() => on.received.some(e => e.type === 'jarvis.voice.response.started'), 'reply playing');
      sendTyped(on, inputTextId(), 'Actually, the weather?');
      await until(() => receipts(on).length === 1, 'typed receipt');
      expect(receipts(on)[0]).toMatchObject({ status: 'accepted' });
      expect(on.upstreamEvents.some(e => e.type === 'response.cancel')).toBe(true);
      expect(on.received.some(e => e.type === 'jarvis.voice.response.cancelled')).toBe(true);

      const off = await iphoneRelay('762', { interruptResponse: false });
      off.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      await speakTurn(off, 'item_talk2', 'Tell me the news');
      off.sendUpstream({ type: 'response.created', response: { id: 'resp_news2' } });
      sendTyped(off, inputTextId(), 'Actually, the weather?');
      await until(() => receipts(off).length === 1, 'busy receipt');
      expect(receipts(off)[0]).toMatchObject({ status: 'rejected', reason: 'busy' });
      expect(off.upstreamEvents.some(e => e.type === 'response.cancel')).toBe(false);
      expect(typedItems(off)).toEqual([]);
    });

    it('refuses Windows-only fields, and CarPlay or Windows-bound calls, without a turn or any Windows authority', async () => {
      const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
      const relay = await iphoneRelay('763', {}, writes);
      const id = inputTextId();
      relay.browser.send(JSON.stringify({
        type: 'jarvis.voice.input_text', clientMessageId: id, text: 'Hello', windowsTabGrant: 'grant',
      }));
      await until(() => receipts(relay).length === 1, 'invalid receipt');
      expect(receipts(relay)[0]).toEqual({
        type: 'jarvis.voice.input_text.receipt', clientMessageId: id, status: 'rejected', reason: 'invalid',
      });
      expect(typedItems(relay)).toEqual([]);

      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      relay.browser.send(JSON.stringify({ type: 'jarvis.voice.input_audio.append', audio: 'AAE=', surface: 'carplay' }));
      await settle(liveSockets);
      const carId = inputTextId();
      sendTyped(relay, carId, 'Hello');
      await until(() => receipts(relay).length === 2, 'carplay receipt');
      expect(receipts(relay)[1]).toEqual({
        type: 'jarvis.voice.input_text.receipt', clientMessageId: carId, status: 'rejected', reason: 'unavailable',
      });
      expect(typedItems(relay)).toEqual([]);
      expect(writes).toEqual([]);
    });
  });

  it('speech, then typed with the mic muted, then speech share one conversation, one reply each and one saved turn each', async () => {
    const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
    const logs: string[] = [];
    const piInputs: ConversationAgentInput[] = [];
    const relay = await startRelay(storeFor('743', writes), {
      async *stream(input) { piInputs.push(input); yield 'Done.'; },
    }, logs, { headers: windowsHeaders });

    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    await speakTurn(relay, 'item_first', 'Hello Jarvis');
    speakReply(relay, 'resp_first', 'Hi Dan.');
    await until(() => writes.length === 2, 'spoken turn saved');

    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.muted' }));
    const id = inputTextId();
    sendTyped(relay, id, '  What is next on my list?  ');
    await until(() => receipts(relay).length === 1, 'typed receipt');
    expect(typedItems(relay)).toEqual([{
      type: 'conversation.item.create',
      item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'What is next on my list?' }] },
    }]);
    expect(responseCreates(relay)).toHaveLength(1);
    expect(writes[2]).toMatchObject({ role: 'dan', text: 'What is next on my list?', model: null });
    expect(receipts(relay)[0]).toEqual({
      type: 'jarvis.voice.input_text.receipt', clientMessageId: id, status: 'accepted', messageId: writes[2]!.id,
    });
    expect(relay.received.filter(e => String(e.type).startsWith('jarvis.voice.input_transcript'))
      .map(e => e.transcript)).toEqual(['Hello Jarvis']);

    speakReply(relay, 'resp_typed', 'Buy milk.');
    await until(() => writes.length === 4, 'typed reply saved');
    expect(relay.received.filter(e => e.type === 'jarvis.voice.response.started')).toHaveLength(2);
    expect(writes.map(w => `${w.role}:${w.text}`)).toEqual([
      'dan:Hello Jarvis', 'jarvis:Hi Dan.', 'dan:What is next on my list?', 'jarvis:Buy milk.',
    ]);

    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    await speakTurn(relay, 'item_second', 'And after that?');
    relay.sendUpstream(completedToolResponse('call_follow', VOICE_TOOL_ASK_JARVIS, { request: 'paraphrase' }));
    await until(() => piInputs.length === 1, 'spoken follow-up PI turn');
    expect(piInputs[0]!.text).toBe('And after that?');
    expect(piInputs[0]!.voiceConversationContext).toContain('Dan: What is next on my list?');
    expect(piInputs[0]!.voiceConversationContext).toContain('Jarvis: Buy milk.');
    expect(writes.filter(w => w.role === 'dan').map(w => w.text)).toEqual([
      'Hello Jarvis', 'What is next on my list?', 'And after that?',
    ]);
    expect(logs.join('')).toContain('voice.typed_input');
    expect(logs.join('')).not.toContain('What is next on my list');
  });

  it('journey: spoken plan, mute, typed constraint, explicit unmute, spoken follow-up uses the constraint in one session', async () => {
    const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
    const logs: string[] = [];
    const piInputs: ConversationAgentInput[] = [];
    const relay = await startRelay(storeFor('790', writes), {
      async *stream(input) { piInputs.push(input); yield 'Moved to Thursday.'; },
    }, logs, { headers: windowsHeaders });
    const published = () => logs.flatMap(c => c.split('\n').filter(Boolean))
      .map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(record => record.msg === 'voice.activity_published')
      .map(record => `${record.state}:${record.reason}`);
    const typedText = 'Keep it under two hours and not on Friday.';

    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    await speakTurn(relay, 'item_plan', 'Plan a team offsite next week');
    speakReply(relay, 'resp_plan', 'Proposed Friday, three hours.');
    await until(() => writes.length === 2, 'plan turn saved');
    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.muted' }));
    const micActivations = published().filter(entry => entry === 'listening:microphone_active').length;
    const appendsBeforeTyped = relay.upstreamEvents.filter(e => e.type === 'input_audio_buffer.append').length;
    const updatesBeforeTyped = sessionUpdates(relay.upstreamEvents).length;

    sendTyped(relay, inputTextId(), typedText);
    await until(() => receipts(relay).length === 1, 'typed receipt');
    speakReply(relay, 'resp_ack', 'Understood, no Friday and under two hours.');
    await until(() => writes.length === 4, 'typed turn and reply saved');
    expect(published().filter(entry => entry === 'listening:microphone_active')).toHaveLength(micActivations);
    expect(relay.upstreamEvents.filter(e => e.type === 'input_audio_buffer.append')).toHaveLength(appendsBeforeTyped);
    expect(sessionUpdates(relay.upstreamEvents)).toHaveLength(updatesBeforeTyped);

    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    await speakTurn(relay, 'item_follow', 'Go ahead and book it');
    relay.sendUpstream(completedToolResponse('call_book', VOICE_TOOL_ASK_JARVIS, { request: 'book it' }));
    await until(() => piInputs.length === 1, 'follow-up PI turn');

    expect(relay.upstreamSockets).toHaveLength(1);
    expect(relay.maiSockets).toHaveLength(1);
    expect(relay.upstreamEvents.some(e => e.type === 'conversation.item.delete' || e.type === 'conversation.item.truncate')).toBe(false);
    expect(typedItems(relay)).toHaveLength(1);
    expect(piInputs[0]!.text).toBe('Go ahead and book it');
    expect(piInputs[0]!.voiceConversationContext).toContain(`Dan: ${typedText}`);
    expect(piInputs[0]!.voiceConversationContext).toContain('Jarvis: Understood, no Friday and under two hours.');
    expect(piInputs[0]!.voiceConversationContext).toContain('Dan: Plan a team offsite next week');
    const typedMessageId = (receipts(relay)[0] as { messageId: string }).messageId;
    expect(windowsOriginForMessage(relay.owner, typedMessageId)).toBeUndefined();
    expect(windowsOriginForMessage(relay.owner, piInputs[0]!.messageId)).toBeUndefined();
    expect(writes.filter(w => w.role === 'dan').map(w => w.text)).toEqual([
      'Plan a team offsite next week', typedText, 'Go ahead and book it',
    ]);
    expect(new Set(writes.map(w => w.id)).size).toBe(writes.length);
    expect(logs.join('')).not.toContain('two hours');
  });

  it('closes a muted microphone that sends audio after a typed turn instead of starting it', async () => {
    const relay = await startRelay(storeFor('791'), { async *stream() { yield 'unused'; } }, undefined, { headers: windowsHeaders });
    sendTyped(relay, inputTextId(), 'Note this while muted');
    await until(() => receipts(relay).length === 1, 'typed receipt');
    const closed = new Promise<number>(resolve => relay.browser.once('close', code => resolve(code)));
    relay.browser.send(JSON.stringify({ type: 'jarvis.voice.input_audio.append', audio: Buffer.alloc(320, 7).toString('base64') }));
    expect(await closed).toBe(1008);
    expect(relay.upstreamEvents.some(e => e.type === 'input_audio_buffer.append')).toBe(false);
  });

  it('answers not_ready before the session is ready without storing or binding, then accepts the same id after ready', async () => {
    const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
    const relay = await startRelay(storeFor('794', writes), { async *stream() { yield 'unused'; } }, undefined, {
      headers: windowsHeaders, holdReady: true,
    });
    expect(relay.received.some(e => e.type === 'jarvis.voice.input_text.ready')).toBe(false);
    const id = inputTextId();
    sendTyped(relay, id, 'Too soon');
    await until(() => receipts(relay).length === 1, 'not_ready receipt');
    expect(receipts(relay)[0]).toEqual({
      type: 'jarvis.voice.input_text.receipt', clientMessageId: id, status: 'rejected', reason: 'not_ready',
    });
    expect(typedItems(relay)).toEqual([]);
    expect(writes).toEqual([]);

    relay.releaseReady();
    await until(() => relay.received.some(e => e.type === 'jarvis.voice.input_text.ready'), 'ready');
    sendTyped(relay, id, 'Too soon');
    await until(() => receipts(relay).length === 2, 'accepted receipt');
    expect(receipts(relay)[1]).toMatchObject({ clientMessageId: id, status: 'accepted' });
    expect(typedItems(relay)).toHaveLength(1);
    expect(writes.filter(w => w.role === 'dan')).toHaveLength(1);
  });

  it('gives PI the exact typed request with the same single saved message and no duplicate side effects', async () => {
    const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
    const piInputs: ConversationAgentInput[] = [];
    const relay = await startRelay(storeFor('744', writes), {
      async *stream(input) { piInputs.push(input); yield 'Added.'; },
    }, undefined, { headers: windowsHeaders });
    sendTyped(relay, inputTextId(), 'Add milk to my shopping list');
    await until(() => receipts(relay).length === 1, 'typed receipt');
    relay.sendUpstream({ type: 'response.created', response: { id: 'resp_tool' } });
    relay.sendUpstream(completedToolResponse('call_typed', VOICE_TOOL_ASK_JARVIS, { request: 'a paraphrase' }, 'resp_tool'));
    await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_typed'), 'tool output');
    expect(piInputs).toHaveLength(1);
    expect(piInputs[0]!.text).toBe('Add milk to my shopping list');
    expect(piInputs[0]!.messageId).toBe((receipts(relay)[0] as { messageId: string }).messageId);
    expect(writes.filter(w => w.role === 'dan')).toHaveLength(1);
  });

  it('validates input, replays an accepted duplicate without side effects and refuses a conflicting reuse', async () => {
    const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
    const relay = await startRelay(storeFor('745', writes), { async *stream() { yield 'unused'; } }, undefined, {
      headers: windowsHeaders,
    });
    const reasonFor = async (payload: Record<string, unknown>) => {
      const before = receipts(relay).length;
      relay.browser.send(JSON.stringify({ type: 'jarvis.voice.input_text', ...payload }));
      await until(() => receipts(relay).length > before, 'rejection');
      return (receipts(relay).at(-1) as { reason?: string }).reason;
    };
    expect(await reasonFor({ clientMessageId: inputTextId(), text: '  \n ' })).toBe('invalid');
    expect(await reasonFor({ clientMessageId: inputTextId(), text: 'x'.repeat(4001) })).toBe('invalid');
    expect(await reasonFor({ clientMessageId: inputTextId(), text: '\ud800' })).toBe('invalid');
    expect(await reasonFor({ clientMessageId: inputTextId(), text: 'Hello', extra: true })).toBe('invalid');
    expect(typedItems(relay)).toEqual([]);

    const id = inputTextId();
    sendTyped(relay, id, 'Hello there');
    await until(() => receipts(relay).length === 5, 'accepted receipt');
    const accepted = receipts(relay).at(-1);
    sendTyped(relay, id.toUpperCase(), 'Hello there');
    await until(() => receipts(relay).length === 6, 'replayed receipt');
    expect(receipts(relay).at(-1)).toMatchObject({ status: 'accepted', messageId: (accepted as { messageId: string }).messageId });
    expect(await reasonFor({ clientMessageId: id, text: 'Something else' })).toBe('conflict');
    expect(typedItems(relay)).toHaveLength(1);
    expect(responseCreates(relay)).toHaveLength(1);
    expect(writes).toHaveLength(1);

    const closed = new Promise<number>(resolve => relay.browser.once('close', code => resolve(code)));
    relay.browser.send(JSON.stringify({ type: 'jarvis.voice.input_text', clientMessageId: 'not-a-uuid', text: 'Hi' }));
    expect(await closed).toBe(1008);
  });

  it('with interruptResponse off, rejects busy before any mutation during a pending, active, spoken or tool turn, then accepts again once idle', async () => {
    const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
    let releasePi!: () => void;
    let piStarted = false;
    const piGate = new Promise<void>(resolve => { releasePi = resolve; });
    const relay = await startRelay(storeFor('746', writes), {
      async *stream() { piStarted = true; await piGate; yield 'Done.'; },
    }, undefined, { headers: windowsHeaders, interruptResponse: false });
    const expectBusy = async () => {
      const before = receipts(relay).length;
      sendTyped(relay, inputTextId(), 'Interrupting text');
      await until(() => receipts(relay).length > before, 'busy receipt');
      expect(receipts(relay).at(-1)).toMatchObject({ status: 'rejected', reason: 'busy' });
    };

    sendTyped(relay, inputTextId(), 'First typed turn');
    await until(() => receipts(relay).length === 1, 'first receipt');
    await expectBusy(); // owner turn queued, response not yet created
    relay.sendUpstream({ type: 'response.created', response: { id: 'resp_busy' } });
    await expectBusy(); // active response
    relay.sendUpstream(completedToolResponse('call_busy', VOICE_TOOL_ASK_JARVIS, { request: 'x' }, 'resp_busy'));
    await until(() => piStarted, 'tool running');
    await expectBusy(); // tool running
    releasePi();
    await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_busy'), 'tool output');
    relay.sendUpstream({ type: 'response.created', response: { id: 'resp_resume' } });
    relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: 'resp_resume', transcript: 'Done.' });
    relay.sendUpstream({ type: 'response.done', response: { id: 'resp_resume', status: 'completed' } });
    await until(() => writes.length === 2, 'turn saved');

    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_live' });
    await settle(liveSockets);
    await expectBusy(); // active mic speech
    relay.sendUpstream({ type: 'input_audio_buffer.speech_stopped' });
    await relay.commitTurn('item_live');
    relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Spoken turn' });
    await expectBusy(); // spoken turn waiting for its reply
    expect(typedItems(relay)).toHaveLength(1);
    expect(writes.filter(w => w.text === 'Interrupting text')).toEqual([]);

    speakReply(relay, 'resp_spoken', 'Okay.');
    await until(() => writes.length === 4, 'spoken turn saved');
    const idle = inputTextId();
    sendTyped(relay, idle, 'Now it is quiet');
    await until(() => receipts(relay).some(r => r.clientMessageId === idle && r.status === 'accepted'), 'accepted when idle');
    expect(typedItems(relay)).toHaveLength(2);
  });

  it('keeps a typed turn saved once when the browser disconnects before the receipt, and never sends it to the model afterwards', async () => {
    const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
    let releaseSave!: () => void;
    const saveGate = new Promise<void>(resolve => { releaseSave = resolve; });
    let saveCalls = 0;
    const base = storeFor('747', writes);
    const store = { ...base, addMessage: async (input: Parameters<ConversationStore['addMessage']>[0]) => {
      saveCalls += 1;
      await saveGate;
      return base.addMessage(input);
    } } as unknown as ConversationStore;
    const relay = await startRelay(store, { async *stream() { yield 'unused'; } }, undefined, { headers: windowsHeaders });
    const id = inputTextId();
    sendTyped(relay, id, 'Save me once');
    sendTyped(relay, id, 'Save me once');
    await until(() => saveCalls === 1, 'press save started');
    expect(typedItems(relay)).toHaveLength(0); // nothing reaches the model before the press is stored
    relay.browser.terminate();
    await settle(liveSockets); // the relay has seen the disconnect before the save returns
    releaseSave();
    await until(() => writes.length === 1, 'saved after disconnect');
    await settle(liveSockets);
    expect(saveCalls).toBe(1);
    expect(writes).toHaveLength(1);
    expect(typedItems(relay)).toHaveLength(0);
    expect(receipts(relay)).toEqual([]);
  });

  it('leaves the outcome unknown instead of rejecting when an id still waiting for its receipt is reused', async () => {
    const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
    let releaseSave!: () => void;
    const saveGate = new Promise<void>(resolve => { releaseSave = resolve; });
    let saveCalls = 0;
    const base = storeFor('749', writes);
    const store = { ...base, addMessage: async (input: Parameters<ConversationStore['addMessage']>[0]) => {
      saveCalls += 1;
      await saveGate;
      return base.addMessage(input);
    } } as unknown as ConversationStore;
    const relay = await startRelay(store, { async *stream() { yield 'unused'; } }, undefined, { headers: windowsHeaders });
    const id = inputTextId();
    sendTyped(relay, id, 'First wording');
    await until(() => saveCalls === 1, 'press save started');
    const closed = new Promise<number>(resolve => relay.browser.once('close', code => resolve(code)));
    sendTyped(relay, id, 'Different wording');
    await new Promise(resolve => setTimeout(resolve, 150)); // the close waits for the save, so nothing signals the second event
    releaseSave();
    expect(await closed).toBe(1008);
    await until(() => writes.some(w => w.role === 'dan'), 'saved once');
    expect(writes.filter(w => w.role === 'dan').map(w => w.text)).toEqual(['First wording']);
    expect(typedItems(relay)).toHaveLength(0);
    expect(receipts(relay).every(r => r.status === 'accepted')).toBe(true);
  });

  it('settles an interrupted typed turn once and allows the next typed turn', async () => {
    const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
    const relay = await startRelay(storeFor('748', writes), { async *stream() { yield 'unused'; } }, undefined, {
      headers: windowsHeaders,
    });
    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    sendTyped(relay, inputTextId(), 'Tell me a long story');
    await until(() => receipts(relay).length === 1, 'receipt');
    relay.sendUpstream({ type: 'response.created', response: { id: 'resp_long' } });
    relay.sendUpstream({
      type: 'response.output_audio.delta', response_id: 'resp_long', delta: Buffer.alloc(64, 4).toString('base64'),
    });
    relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_barge' });
    await until(() => relay.upstreamEvents.some(e => e.type === 'response.cancel'), 'response cancelled');
    relay.sendUpstream({ type: 'response.done', response: { id: 'resp_long', status: 'cancelled' } }, { unbound: true });
    relay.sendUpstream({ type: 'input_audio_buffer.speech_stopped' });
    await relay.commitTurn('item_barge');
    relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Never mind' });
    speakReply(relay, 'resp_next', 'Sure.');
    await until(() => writes.filter(w => w.role === 'dan').length === 2, 'both owner turns saved');
    expect(writes.filter(w => w.text === 'Tell me a long story')).toHaveLength(1);
    const next = inputTextId();
    sendTyped(relay, next, 'Another one');
    await until(() => receipts(relay).some(r => r.clientMessageId === next && r.status === 'accepted'), 'next accepted');
  });

  it('binds the Windows origin from a typed-first call without forwarding the origin or grant upstream', async () => {
    const relay = await startRelay(storeFor('749'), { async *stream() { yield 'unused'; } }, undefined, { headers: windowsHeaders });
    const lease = crypto.randomUUID();
    const connection = relay.broker.connect(relay.owner, () => true, false, lease);
    relay.broker.updateSnapshot(relay.owner, connection.sessionId, {
      device: { kind: 'desktop' }, windows: [], contextPanelOpen: true,
    }, lease);
    const before = sessionUpdates(relay.upstreamEvents).length;
    const id = inputTextId();
    relay.browser.send(JSON.stringify({
      type: 'jarvis.voice.input_text',
      clientMessageId: id,
      text: 'Open my notes',
      windowsOrigin: { sessionId: connection.sessionId, surface: 'desktop' },
    }));
    await until(() => receipts(relay).length === 1, 'receipt');
    expect(receipts(relay)[0]).toMatchObject({ status: 'accepted' });
    expect(sessionUpdates(relay.upstreamEvents).length).toBeGreaterThan(before);
    expect(sessionUpdates(relay.upstreamEvents).at(-1)?.session.tools?.map(t => t.name))
      .toEqual([VOICE_TOOL_ASK_JARVIS, VOICE_TOOL_CONTROL_WINDOWS]);
    expect(JSON.stringify(relay.upstreamEvents)).not.toContain(connection.sessionId);

    const stale = await startRelay(storeFor('750'), { async *stream() { yield 'unused'; } }, undefined, { headers: windowsHeaders });
    const closed = new Promise<number>(resolve => stale.browser.once('close', code => resolve(code)));
    stale.browser.send(JSON.stringify({
      type: 'jarvis.voice.input_text',
      clientMessageId: inputTextId(),
      text: 'Open my notes',
      windowsOrigin: { sessionId: crypto.randomUUID(), surface: 'desktop' },
    }));
    expect(await closed).toBe(1008);
    expect(typedItems(stale)).toEqual([]);
  });

  describe('interrupting spoken playback and tools', () => {
    it('with interruptResponse on, cancels an active spoken reply, adds the item at once and creates the reply after the cancelled response ends', async () => {
      const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
      const relay = await startRelay(storeFor('751', writes), { async *stream() { yield 'unused'; } }, undefined, {
        headers: windowsHeaders,
      });
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      await speakTurn(relay, 'item_talk', 'Tell me the news');
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_news' } });
      relay.sendUpstream({
        type: 'response.output_audio.delta', response_id: 'resp_news', delta: Buffer.alloc(64, 2).toString('base64'),
      });
      await until(() => relay.received.some(e => e.type === 'jarvis.voice.response.started'), 'reply playing');

      const id = inputTextId();
      sendTyped(relay, id, 'Actually, what is the weather?');
      await until(() => receipts(relay).length === 1, 'typed receipt');
      expect(receipts(relay)[0]).toMatchObject({ clientMessageId: id, status: 'accepted' });
      expect(relay.upstreamEvents.some(e => e.type === 'response.cancel')).toBe(true);
      expect(relay.received.some(e => e.type === 'jarvis.voice.response.cancelled')).toBe(true);
      expect(typedItems(relay)).toHaveLength(1);
      expect(responseCreates(relay)).toHaveLength(0);

      const receivedBeforeLate = relay.received.length;
      relay.sendUpstream({
        type: 'response.output_audio.delta', response_id: 'resp_news', delta: Buffer.alloc(64, 9).toString('base64'),
      });
      relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: 'resp_news', transcript: 'Late stale words' });
      await settle(liveSockets);
      expect(relay.received.slice(receivedBeforeLate)).toEqual([]);
      expect(writes.some(w => w.text.includes('Late stale'))).toBe(false);

      relay.sendUpstream({ type: 'response.done', response: { id: 'resp_news', status: 'cancelled' } });
      await until(() => responseCreates(relay).length === 1, 'reply created after the cancelled response');
      speakReply(relay, 'resp_weather', 'Sunny.');
      await until(() => writes.some(w => w.text === 'Sunny.'), 'typed reply saved');
      expect(writes.filter(w => w.text === 'Actually, what is the weather?')).toHaveLength(1);
      expect(responseCreates(relay)).toHaveLength(1);
    });

    it('lets speech supersede a typed reply that is still waiting for the cancelled response: no orphaned or replayed answer, no stale mail', async () => {
      const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
      const logs: string[] = [];
      const bound: Array<WindowsTurnOrigin | undefined> = [];
      const relay = await startRelay(storeFor('795', writes), {
        async *stream(input) { bound.push(windowsOriginForMessage(relay.owner, input.messageId)); yield 'Done.'; },
      }, logs, { headers: windowsHeaders });
      relay.app.mailService = { google: {} as never };
      const lease = crypto.randomUUID();
      const connection = relay.broker.connect(relay.owner, () => true, false, lease);
      relay.broker.updateSnapshot(relay.owner, connection.sessionId, {
        device: { kind: 'desktop' }, windows: [], contextPanelOpen: true,
      }, lease);
      const windowsOrigin = { sessionId: connection.sessionId, surface: 'desktop' };
      const selection = { accountId: 'account', threadId: 'thread', messageId: 'syntheticPrivateMailId', revision: 'v1' };
      const activity = () => logs.flatMap(c => c.split('\n').filter(Boolean))
        .map(line => JSON.parse(line) as Record<string, unknown>)
        .filter(record => record.msg === 'voice.activity_published')
        .map(record => record.state);

      const firstId = inputTextId();
      relay.browser.send(JSON.stringify({
        type: 'jarvis.voice.input_text', clientMessageId: firstId, text: 'Summarise this mail', windowsOrigin, mailSelection: selection,
      }));
      await until(() => receipts(relay).length === 1, 'first receipt');
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_news' } });
      relay.sendUpstream({
        type: 'response.output_audio.delta', response_id: 'resp_news', delta: Buffer.alloc(64, 2).toString('base64'),
      });
      await until(() => relay.received.some(e => e.type === 'jarvis.voice.response.started'), 'reply playing');
      expect(responseCreates(relay)).toHaveLength(1);

      const typedId = inputTextId();
      sendTyped(relay, typedId, 'Correction: the other one');
      await until(() => receipts(relay).length === 2, 'typed receipt');
      expect(receipts(relay)[1]).toMatchObject({ clientMessageId: typedId, status: 'accepted' });
      expect(responseCreates(relay)).toHaveLength(1);

      // The selection is cleared and Dan interrupts by voice while the typed reply is still deferred.
      relay.browser.send(JSON.stringify({ type: 'jarvis.voice.windows.context', revision: 1, windowsOrigin, mailSelection: null }));
      await until(() => relay.received.some(e => e.type === 'jarvis.voice.windows.context.result' && e.applied), 'cleared');
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_cut' });
      relay.sendUpstream({ type: 'response.done', response: { id: 'resp_news', status: 'cancelled' } }, { unbound: true });
      await settle(liveSockets);
      expect(responseCreates(relay)).toHaveLength(1);
      relay.sendUpstream({ type: 'input_audio_buffer.speech_stopped' });
      await relay.commitTurn('item_cut');
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'No, the other one' });
      relay.sendUpstream(completedToolResponse('call_cut', VOICE_TOOL_ASK_JARVIS, { request: 'x' }));
      await until(() => bound.length === 1, 'spoken PI turn');
      speakReply(relay, 'resp_final', 'Done.');
      await until(() => writes.some(w => w.text === 'Done.'), 'final reply saved');

      expect(bound[0]?.mail).toBeUndefined();
      // The second create resumes the spoken turn's tool call; the superseded typed correction never got one.
      expect(responseCreates(relay)).toHaveLength(2);
      expect(writes.filter(w => w.role === 'dan').map(w => w.text)).toEqual([
        'Summarise this mail', 'Correction: the other one', 'No, the other one',
      ]);
      expect(typedItems(relay)).toHaveLength(2);
      expect(relay.received.filter(e => e.type === 'jarvis.voice.response.started')).toHaveLength(2);
      expect(relay.received.filter(e => e.type === 'jarvis.voice.response.cancelled')).toHaveLength(1);
      expect(activity().at(-1)).not.toBe('interrupted');
      expect(JSON.stringify([logs, relay.upstreamEvents, relay.maiEvents])).not.toContain(selection.messageId);
    });

    describe('a response.create that has been sent but not yet created', () => {
      const clientDeltas = (relay: Awaited<ReturnType<typeof startRelay>>) =>
        relay.received.filter(e => e.type === 'jarvis.voice.output_transcript.delta').map(e => e.delta);
      const staleDeltas = (relay: Awaited<ReturnType<typeof startRelay>>, id: string, text: string) => {
        relay.sendUpstream({
          type: 'response.output_audio.delta', response_id: id, delta: Buffer.alloc(64, 5).toString('base64'),
        });
        relay.sendUpstream({ type: 'response.output_audio_transcript.delta', response_id: id, delta: text });
      };
      const cancelsSent = (relay: Awaited<ReturnType<typeof startRelay>>) =>
        relay.upstreamEvents.filter(e => e.type === 'response.cancel');

      it('keeps one create outstanding when Send follows a tool resume, so the stale answer never claims the typed reply', async () => {
        const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
        const piInputs: ConversationAgentInput[] = [];
        const relay = await startRelay(storeFor('796', writes), {
          async *stream(input) { piInputs.push(input); yield 'Added.'; },
        }, undefined, { headers: windowsHeaders });
        sendTyped(relay, inputTextId(), 'Add milk to my list');
        await until(() => receipts(relay).length === 1, 'first receipt');
        relay.sendUpstream({ type: 'response.created', response: { id: 'resp_tool' } });
        relay.sendUpstream(completedToolResponse('call_a', VOICE_TOOL_ASK_JARVIS, { request: 'x' }, 'resp_tool'));
        await until(() => responseCreates(relay).length === 2, 'tool resume create sent');

        const second = inputTextId();
        sendTyped(relay, second, 'Actually, add eggs instead');
        await until(() => receipts(relay).length === 2, 'typed receipt');
        expect(receipts(relay)[1]).toMatchObject({ clientMessageId: second, status: 'accepted' });
        expect(typedItems(relay)).toHaveLength(2);
        expect(responseCreates(relay)).toHaveLength(2);
        expect(cancelsSent(relay)).toHaveLength(0);

        // The provider now creates the resume response the relay already asked for: it is stale and is cancelled, not bound.
        relay.sendUpstream({ type: 'response.created', response: { id: 'resp_resume' } });
        await until(() => cancelsSent(relay).length === 1, 'stale response cancelled');
        staleDeltas(relay, 'resp_resume', 'Stale milk answer');
        relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: 'resp_resume', transcript: 'Stale milk answer' });
        await settle(liveSockets);
        expect(clientDeltas(relay)).toEqual([]);
        expect(responseCreates(relay)).toHaveLength(2);

        relay.sendUpstream({ type: 'response.done', response: { id: 'resp_resume', status: 'cancelled' } });
        await until(() => responseCreates(relay).length === 3, 'typed reply created after the stale terminal');
        // Late duplicate terminals must neither release another create nor close the call.
        relay.sendUpstream({ type: 'response.done', response: { id: 'resp_resume', status: 'cancelled' } });
        relay.sendUpstream({ type: 'response.cancelled', response: { id: 'resp_resume' } });
        await settle(liveSockets);
        expect(responseCreates(relay)).toHaveLength(3);

        speakReply(relay, 'resp_eggs', 'Eggs added.');
        await until(() => writes.some(w => w.text === 'Eggs added.'), 'typed reply saved');
        expect(writes.some(w => w.text.includes('Stale'))).toBe(false);
        expect(writes.filter(w => w.role === 'jarvis').map(w => w.text)).toEqual(['Eggs added.']);
        expect(writes.filter(w => w.role === 'dan').map(w => w.text)).toEqual(['Add milk to my list', 'Actually, add eggs instead']);

        // Speech after the typed reply is a new turn on the same session and claims nothing stale.
        relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
        await speakTurn(relay, 'item_after', 'And the bread?');
        speakReply(relay, 'resp_bread', 'Bread noted.');
        await until(() => writes.some(w => w.text === 'Bread noted.'), 'spoken follow-up saved');
        expect(writes.filter(w => w.role === 'dan')).toHaveLength(3);
        expect(piInputs).toHaveLength(1);
        expect(relay.browser.readyState).toBe(WebSocket.OPEN);
      });

      it('survives a failed cancel of the stale response and a late terminal without closing or double-creating', async () => {
        const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
        const relay = await startRelay(storeFor('797', writes), {
          async *stream() { yield 'Added.'; },
        }, undefined, { headers: windowsHeaders });
        sendTyped(relay, inputTextId(), 'Add milk to my list');
        await until(() => receipts(relay).length === 1, 'first receipt');
        relay.sendUpstream({ type: 'response.created', response: { id: 'resp_tool' } });
        relay.sendUpstream(completedToolResponse('call_b', VOICE_TOOL_ASK_JARVIS, { request: 'x' }, 'resp_tool'));
        await until(() => responseCreates(relay).length === 2, 'tool resume create sent');
        sendTyped(relay, inputTextId(), 'Add eggs');
        await until(() => receipts(relay).length === 2, 'typed receipt');

        relay.sendUpstream({ type: 'response.created', response: { id: 'resp_resume' } });
        await until(() => cancelsSent(relay).length === 1, 'cancel sent');
        // The stale response had already finished: the provider refuses the cancel, then the terminal arrives.
        relay.upstreamSockets[0]!.send(JSON.stringify({
          type: 'error', error: { type: 'invalid_request_error', code: 'response_cancel_not_active', message: 'No active response' },
        }));
        await until(() => responseCreates(relay).length === 3, 'typed reply created after the refused cancel');
        relay.sendUpstream({ type: 'response.done', response: { id: 'resp_resume', status: 'completed' } });
        await settle(liveSockets);
        expect(responseCreates(relay)).toHaveLength(3);
        expect(relay.browser.readyState).toBe(WebSocket.OPEN);
        expect(writes.some(w => w.role === 'jarvis')).toBe(false);

        speakReply(relay, 'resp_eggs', 'Eggs added.');
        await until(() => writes.some(w => w.text === 'Eggs added.'), 'typed reply saved');
        expect(writes.filter(w => w.role === 'jarvis').map(w => w.text)).toEqual(['Eggs added.']);
      });

      it('lets speech supersede a typed reply that waits behind a stale tool resume: the newer turn is answered first and the cut result follows once', async () => {
        const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
        const relay = await startRelay(storeFor('798', writes), {
          async *stream() { yield 'Added.'; },
        }, undefined, { headers: windowsHeaders });
        sendTyped(relay, inputTextId(), 'Add milk to my list');
        await until(() => receipts(relay).length === 1, 'first receipt');
        relay.sendUpstream({ type: 'response.created', response: { id: 'resp_tool' } });
        relay.sendUpstream(completedToolResponse('call_c', VOICE_TOOL_ASK_JARVIS, { request: 'x' }, 'resp_tool'));
        await until(() => responseCreates(relay).length === 2, 'tool resume create sent');
        sendTyped(relay, inputTextId(), 'Add eggs');
        await until(() => receipts(relay).length === 2, 'typed receipt');

        relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
        relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_cut' });
        relay.sendUpstream({ type: 'response.created', response: { id: 'resp_resume' } });
        await until(() => cancelsSent(relay).length === 1, 'stale response cancelled once');
        relay.sendUpstream({ type: 'response.done', response: { id: 'resp_resume', status: 'cancelled' } });
        await settle(liveSockets);
        expect(responseCreates(relay)).toHaveLength(2);

        relay.sendUpstream({ type: 'input_audio_buffer.speech_stopped' });
        await relay.commitTurn('item_cut');
        relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'No, bread' });
        speakReply(relay, 'resp_bread', 'Bread noted.');
        await until(() => writes.some(w => w.text === 'Bread noted.'), 'spoken reply saved');
        // The milk result Dan never heard is not lost: it is spoken once after his newer turn, and says nothing in its place.
        await until(() => responseCreates(relay).length === 3, 'the cut milk result owed after the newer turn');
        speakReply(relay, 'resp_late', 'Milk added.');
        await until(() => writes.some(w => w.text === 'Milk added.'), 'owed result spoken');
        await settle(liveSockets);
        expect(responseCreates(relay)).toHaveLength(3);
        expect(writes.filter(w => w.role === 'dan').map(w => w.text)).toEqual(['Add milk to my list', 'Add eggs', 'No, bread']);
        expect(writes.filter(w => w.role === 'jarvis').map(w => w.text)).toEqual(['Bread noted.', 'Milk added.']);
      });

      it('keeps one create outstanding when Send follows a status announcement that has no response yet', async () => {
        const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
        const relay = await startRelay(storeFor('799', writes), {
          async *stream() { yield 'unused'; },
        }, undefined, { headers: windowsHeaders });
        relay.app.nowEventHub.publish({ type: 'status', kind: 'deployment_failed' });
        await new Promise(resolve => setTimeout(resolve, 600));
        await until(() => responseCreates(relay).length === 1, 'status announcement create sent');

        const id = inputTextId();
        sendTyped(relay, id, 'Never mind, what time is it?');
        await until(() => receipts(relay).length === 1, 'typed receipt');
        expect(receipts(relay)[0]).toMatchObject({ clientMessageId: id, status: 'accepted' });
        expect(responseCreates(relay)).toHaveLength(1);

        relay.sendUpstream({ type: 'response.created', response: { id: 'resp_status' } });
        await until(() => cancelsSent(relay).length === 1, 'announcement response cancelled');
        staleDeltas(relay, 'resp_status', 'A deployment has failed.');
        await settle(liveSockets);
        expect(clientDeltas(relay)).toEqual([]);
        relay.sendUpstream({ type: 'response.done', response: { id: 'resp_status', status: 'cancelled' } });
        await until(() => responseCreates(relay).length === 2, 'typed reply created after the announcement ended');
        speakReply(relay, 'resp_time', 'Noon.');
        await until(() => writes.some(w => w.text === 'Noon.'), 'typed reply saved');
        expect(writes.some(w => w.text.includes('deployment'))).toBe(false);
        expect(writes.filter(w => w.role === 'jarvis').map(w => w.text)).toEqual(['Noon.']);
        expect(responseCreates(relay)).toHaveLength(2);
      });

      describe('when the provider starts a response of its own around the relay\'s create', () => {
        type Relay = Awaited<ReturnType<typeof startRelay>>;
        const tagOf = (relay: Relay, index: number) =>
          (responseCreates(relay)[index]!.response as { metadata: { jarvis_create: string } }).metadata.jarvis_create;
        const createdFor = (relay: Relay, index: number, id: string) =>
          relay.sendUpstream({ type: 'response.created', response: { id, metadata: { jarvis_create: tagOf(relay, index) } } });
        const targetedCancels = (relay: Relay) =>
          cancelsSent(relay).filter(e => typeof e.response_id === 'string');
        const audioReply = (relay: Relay, id: string, transcript: string, tagIndex?: number) => {
          if (tagIndex === undefined) relay.sendUpstream({ type: 'response.created', response: { id } });
          else createdFor(relay, tagIndex, id);
          relay.sendUpstream({ type: 'response.output_audio.delta', response_id: id, delta: Buffer.alloc(64, 3).toString('base64') });
          relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: id, transcript });
          relay.sendUpstream({ type: 'response.done', response: { id, status: 'completed' } });
        };
        // A typed turn whose tool batch completed: the resume create (index 1) is on the wire, its response not yet created.
        const startWithResumeInFlight = async (
          sessionId: string,
          writes: Array<{ id: string; role: string; text: string; model: string | null }>,
          logs?: string[],
        ) => {
          const relay = await startRelay(storeFor(sessionId, writes), {
            async *stream() { yield 'Added.'; },
          }, logs, { headers: windowsHeaders });
          sendTyped(relay, inputTextId(), 'Add milk to my list');
          await until(() => receipts(relay).length === 1, 'first receipt');
          createdFor(relay, 0, 'resp_tool');
          relay.sendUpstream(completedToolResponse('call_x', VOICE_TOOL_ASK_JARVIS, { request: 'x' }, 'resp_tool'));
          await until(() => responseCreates(relay).length === 2, 'tool resume create sent');
          return relay;
        };

        it('keeps the speech response that was created before an interrupted resume, cancelling only the resume by ID, and speaks the cut result afterwards', async () => {
          const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
          const relay = await startWithResumeInFlight('801', writes);
          relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
          await speakTurn(relay, 'item_cut', 'No, add eggs');
          // The provider's own response to the new speech is created first and carries no tag of ours.
          relay.sendUpstream({ type: 'response.created', response: { id: 'resp_speech' } });
          createdFor(relay, 1, 'resp_resume');
          await until(() => targetedCancels(relay).length === 1, 'resume cancelled by id');
          expect(targetedCancels(relay)[0]).toMatchObject({ type: 'response.cancel', response_id: 'resp_resume' });
          expect(cancelsSent(relay)).toHaveLength(1);

          relay.sendUpstream({ type: 'response.output_audio.delta', response_id: 'resp_resume', delta: Buffer.alloc(64, 5).toString('base64') });
          relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: 'resp_resume', transcript: 'Stale milk answer' });
          relay.sendUpstream({ type: 'response.output_audio.delta', response_id: 'resp_speech', delta: Buffer.alloc(64, 3).toString('base64') });
          relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: 'resp_speech', transcript: 'Eggs added.' });
          relay.sendUpstream({ type: 'response.done', response: { id: 'resp_speech', status: 'completed' } });
          await until(() => writes.some(w => w.text === 'Eggs added.'), 'speech reply saved');
          // Delayed and duplicate terminals of the cancelled resume change nothing.
          relay.sendUpstream({ type: 'response.cancelled', response: { id: 'resp_resume' } });
          relay.sendUpstream({ type: 'response.done', response: { id: 'resp_resume', status: 'cancelled' } });
          relay.sendUpstream({ type: 'response.done', response: { id: 'resp_resume', status: 'cancelled' } });
          await settle(liveSockets);
          // The milk result the cut resume never spoke is owed after the newer reply, and is spoken once.
          await until(() => responseCreates(relay).length === 3, 'cut result owed after the speech reply');
          audioReply(relay, 'resp_owed', 'Milk added.', 2);
          await until(() => writes.some(w => w.text === 'Milk added.'), 'owed result spoken');
          await settle(liveSockets);
          expect(responseCreates(relay)).toHaveLength(3);
          expect(writes.filter(w => w.role === 'jarvis').map(w => w.text)).toEqual(['Eggs added.', 'Milk added.']);

          await speakTurn(relay, 'item_next', 'And bread');
          audioReply(relay, 'resp_bread', 'Bread noted.');
          await until(() => writes.some(w => w.text === 'Bread noted.'), 'next spoken reply saved');
          expect(writes.filter(w => w.role === 'dan').map(w => w.text)).toEqual(['Add milk to my list', 'No, add eggs', 'And bread']);
          expect(relay.browser.readyState).toBe(WebSocket.OPEN);
        });

        it('does not let a refused cancel of the orphan clear the speech response that is active', async () => {
          const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
          const relay = await startWithResumeInFlight('802', writes);
          relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
          await speakTurn(relay, 'item_cut', 'No, add eggs');
          relay.sendUpstream({ type: 'response.created', response: { id: 'resp_speech' } });
          createdFor(relay, 1, 'resp_resume');
          await until(() => targetedCancels(relay).length === 1, 'resume cancelled by id');
          relay.upstreamSockets[0]!.send(JSON.stringify({
            type: 'error',
            error: {
              type: 'invalid_request_error', code: 'response_cancel_not_active', message: 'No active response',
              event_id: targetedCancels(relay)[0]!.event_id,
            },
          }));
          await settle(liveSockets);
          expect(relay.browser.readyState).toBe(WebSocket.OPEN);

          // Speech is still the active response: Dan's typed Send cancels it, so the relay never forgot it.
          sendTyped(relay, inputTextId(), 'Stop, add bread');
          await until(() => cancelsSent(relay).length === 2, 'speech cancelled by the typed Send');
          expect(cancelsSent(relay)[1]).toEqual({ type: 'response.cancel' });
          expect(responseCreates(relay)).toHaveLength(2);
        });

        it('sends a resume the provider refused as a second response again once its own response ends, once', async () => {
          const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
          const relay = await startWithResumeInFlight('803', writes);
          relay.sendUpstream({ type: 'response.created', response: { id: 'resp_vad' } });
          relay.upstreamSockets[0]!.send(JSON.stringify({
            type: 'error',
            error: {
              type: 'invalid_request_error', code: 'conversation_already_has_active_response',
              message: 'Active response in progress', event_id: tagOf(relay, 1),
            },
          }));
          await settle(liveSockets);
          expect(relay.browser.readyState).toBe(WebSocket.OPEN);
          expect(responseCreates(relay)).toHaveLength(2);
          relay.sendUpstream({ type: 'response.done', response: { id: 'resp_vad', status: 'completed' } });
          await until(() => responseCreates(relay).length === 3, 'resume sent again after the provider response ended');
          expect(tagOf(relay, 2)).not.toBe(tagOf(relay, 1));
          audioReply(relay, 'resp_resume', 'Milk added.', 2);
          await until(() => writes.some(w => w.text === 'Milk added.'), 'resume reply saved');
          expect(writes.filter(w => w.role === 'jarvis').map(w => w.text)).toEqual(['Milk added.']);
          expect(cancelsSent(relay)).toHaveLength(0);
        });

        it('still dispatches the tool call of a provider-initiated speech response created while a resume create is unanswered', async () => {
          const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
          const piInputs: ConversationAgentInput[] = [];
          const relay = await startRelay(storeFor('805', writes), {
            async *stream(input) { piInputs.push(input); yield 'Added.'; },
          }, undefined, { headers: windowsHeaders });
          sendTyped(relay, inputTextId(), 'Add milk to my list');
          await until(() => receipts(relay).length === 1, 'first receipt');
          createdFor(relay, 0, 'resp_tool');
          relay.sendUpstream(completedToolResponse('call_x', VOICE_TOOL_ASK_JARVIS, { request: 'x' }, 'resp_tool'));
          await until(() => responseCreates(relay).length === 2, 'tool resume create sent');
          await until(() => piInputs.length === 1, 'first PI turn');

          relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
          await speakTurn(relay, 'item_cut', 'Also add eggs');
          // The provider answers the new speech itself and calls the tool, before it has acknowledged the resume create.
          relay.sendUpstream({ type: 'response.created', response: { id: 'resp_speech' } });
          relay.sendUpstream(completedToolResponse('call_y', VOICE_TOOL_ASK_JARVIS, { request: 'eggs' }, 'resp_speech'));
          await until(() => piInputs.length === 2, 'speech tool call reached PI');
          await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_y'), 'speech tool output');
          createdFor(relay, 1, 'resp_resume');
          expect(targetedCancels(relay).filter(c => c.response_id === 'resp_speech')).toHaveLength(0);
          expect(functionOutputs(relay.upstreamEvents).filter(o => o.callId === 'call_y')).toHaveLength(1);
          expect(relay.browser.readyState).toBe(WebSocket.OPEN);
        });

        it('releases the typed reply when the cancelled stale response never sends a terminal, ignores that terminal when it finally comes, and still speaks the cut result', async () => {
          const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
          const logs: string[] = [];
          const relay = await startWithResumeInFlight('806', writes, logs);
          sendTyped(relay, inputTextId(), 'Actually, add eggs');
          await until(() => receipts(relay).length === 2, 'typed receipt');
          createdFor(relay, 1, 'resp_resume');
          await until(() => cancelsSent(relay).length === 1, 'stale resume cancelled');
          expect(responseCreates(relay)).toHaveLength(2);

          // No response.done or response.cancelled ever follows: the typed reply must not wait for it forever.
          clock.runTo(clock.now() + 10_100);
          await until(() => responseCreates(relay).length === 3, 'typed reply created without the terminal');
          expect(logs.join('\n')).toContain('voice.response_terminal_missing');
          audioReply(relay, 'resp_eggs', 'Eggs added.', 2);
          await until(() => writes.some(w => w.text === 'Eggs added.'), 'typed reply saved');

          // The late terminal of the stale response neither closes the call nor releases or replays anything.
          relay.sendUpstream({ type: 'response.done', response: { id: 'resp_resume', status: 'cancelled' } });
          await settle(liveSockets);
          expect(relay.browser.readyState).toBe(WebSocket.OPEN);

          // The milk result the stale resume never spoke follows the typed reply, once.
          await until(() => responseCreates(relay).length === 4, 'cut result owed after the typed reply');
          audioReply(relay, 'resp_owed', 'Milk added.', 3);
          await until(() => writes.some(w => w.text === 'Milk added.'), 'owed result spoken');
          await settle(liveSockets);
          expect(responseCreates(relay)).toHaveLength(4);
          expect(writes.filter(w => w.role === 'jarvis').map(w => w.text)).toEqual(['Eggs added.', 'Milk added.']);
          expect(relay.browser.readyState).toBe(WebSocket.OPEN);
        });

        describe('response ownership', () => {
          const sentTexts = (relay: Relay) => typedItems(relay).map(e =>
            ((e.item as { content: Array<{ text?: string }> }).content[0]?.text));
          const startTypedPending = async (
            sessionId: string,
            writes: Array<{ id: string; role: string; text: string; model: string | null }>,
            piInputs: string[],
            options: { interruptResponse: boolean; echoProven: boolean },
          ) => {
            const relay = await startRelay(storeFor(sessionId, writes), {
              async *stream(input) { piInputs.push(input.text); yield 'Done.'; },
            }, undefined, { headers: windowsHeaders, interruptResponse: options.interruptResponse });
            let createIndex = 0;
            if (options.echoProven) {
              sendTyped(relay, inputTextId(), 'Hello');
              await until(() => receipts(relay).length === 1, 'hello receipt');
              audioReply(relay, 'resp_hello', 'Hi.', 0);
              await until(() => writes.some(w => w.text === 'Hi.'), 'hello reply saved');
              createIndex = 1;
            }
            sendTyped(relay, inputTextId(), 'Add milk to my list');
            await until(() => responseCreates(relay).length === createIndex + 1, 'typed create sent');
            return { relay, createIndex };
          };

          it.each([
            ['with speech interruption on', true],
            ['with speech interruption off', false],
          ])('%s and the echo proven, answers Dan\'s speech with his own words while the typed create is unanswered', async (_name, interruptResponse) => {
            const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
            const piInputs: string[] = [];
            const { relay, createIndex } = await startTypedPending(
              interruptResponse ? '807' : '808', writes, piInputs, { interruptResponse, echoProven: true },
            );
            relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
            await speakTurn(relay, 'item_cut', 'No, add eggs');
            // The provider's own response to the speech arrives first and is untagged.
            relay.sendUpstream({ type: 'response.created', response: { id: 'resp_vad' } });
            relay.sendUpstream(completedToolResponse('call_v', VOICE_TOOL_ASK_JARVIS, { request: 'x' }, 'resp_vad'));
            await until(() => piInputs.length === 1, 'speech tool call reached PI');
            expect(piInputs).toEqual(['No, add eggs']);
            expect(targetedCancels(relay).filter(c => c.response_id === 'resp_vad')).toHaveLength(0);
            await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_v'), 'speech tool output');

            // The typed create's own response shows up late: it never reaches PI and never takes the spoken turn's place.
            createdFor(relay, createIndex, 'resp_typed');
            await settle(liveSockets);
            expect(piInputs).toEqual(['No, add eggs']);
            expect(relay.browser.readyState).toBe(WebSocket.OPEN);
          });

          it.each([
            ['with speech interruption on', true],
            ['with speech interruption off', false],
          ])('%s and no echo seen, sets an ambiguous response aside instead of answering either turn with it', async (_name, interruptResponse) => {
            const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
            const piInputs: string[] = [];
            const logs: string[] = [];
            const relay = await startRelay(storeFor(interruptResponse ? '809' : '810', writes), {
              async *stream(input) { piInputs.push(input.text); yield 'Done.'; },
            }, logs, { headers: windowsHeaders, interruptResponse });
            sendTyped(relay, inputTextId(), 'Add milk to my list');
            await until(() => responseCreates(relay).length === 1, 'typed create sent');
            relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
            await speakTurn(relay, 'item_cut', 'No, add eggs');
            // Nothing says whether this untagged response is the typed create's or the provider's reply to the speech.
            audioReply(relay, 'resp_unknown', 'Eggs added.');
            relay.sendUpstream(completedToolResponse('call_u', VOICE_TOOL_ASK_JARVIS, { request: 'x' }, 'resp_unknown'));
            await settle(liveSockets);
            expect(targetedCancels(relay).map(c => c.response_id)).toContain('resp_unknown');
            expect(piInputs).toEqual([]);
            expect(writes.filter(w => w.role === 'jarvis')).toEqual([]);
            expect(logs.join('\n')).toContain('voice.response_ownership_uncertain');
            expect(relay.browser.readyState).toBe(WebSocket.OPEN);

            // The other turn's reply may still come: it is set aside too, and neither turn reaches PI.
            audioReply(relay, 'resp_unknown_2', 'Milk added.');
            relay.sendUpstream(completedToolResponse('call_u2', VOICE_TOOL_ASK_JARVIS, { request: 'y' }, 'resp_unknown_2'));
            await settle(liveSockets);
            expect(targetedCancels(relay).map(c => c.response_id)).toContain('resp_unknown_2');
            expect(piInputs).toEqual([]);
            expect(writes.filter(w => w.role === 'jarvis')).toEqual([]);

            // Both turns stay in the conversation; once the window has passed Dan's next spoken turn is answered normally.
            clock.runTo(clock.now() + 10_100);
            await settle(liveSockets);
            expect(writes.filter(w => w.role === 'dan').map(w => w.text)).toContain('No, add eggs');
            await speakTurn(relay, 'item_again', 'Add eggs');
            audioReply(relay, 'resp_vad', '');
            relay.sendUpstream(completedToolResponse('call_v', VOICE_TOOL_ASK_JARVIS, { request: 'x' }, 'resp_vad'));
            await until(() => piInputs.length === 1, 'repeated speech reached PI');
            expect(piInputs).toEqual(['Add eggs']);
            expect(relay.browser.readyState).toBe(WebSocket.OPEN);
          });

          it('with no echo seen, a typed reply that arrives before any speech is heard, and the speech after it is answered on its own', async () => {
            const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
            const piInputs: string[] = [];
            const relay = await startRelay(storeFor('815', writes), {
              async *stream(input) { piInputs.push(input.text); yield 'Done.'; },
            }, undefined, { headers: windowsHeaders, interruptResponse: false });
            sendTyped(relay, inputTextId(), 'Add milk to my list');
            await until(() => responseCreates(relay).length === 1, 'typed create sent');
            audioReply(relay, 'resp_typed', 'Milk added.');
            await until(() => writes.some(w => w.text === 'Milk added.'), 'typed reply saved');
            expect(targetedCancels(relay)).toEqual([]);

            relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
            await speakTurn(relay, 'item_eggs', 'Add eggs');
            audioReply(relay, 'resp_vad', '');
            relay.sendUpstream(completedToolResponse('call_v', VOICE_TOOL_ASK_JARVIS, { request: 'x' }, 'resp_vad'));
            await until(() => piInputs.length === 1, 'speech reached PI');
            expect(piInputs).toEqual(['Add eggs']);
            expect(targetedCancels(relay)).toEqual([]);
          });

          it('with no echo seen, sets aside the late untagged reply of a create given up on, so it neither answers nor runs a tool for the next Send', async () => {
            const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
            const piInputs: string[] = [];
            const logs: string[] = [];
            const relay = await startRelay(storeFor('816', writes), {
              async *stream(input) { piInputs.push(input.text); yield 'Done.'; },
            }, logs, { headers: windowsHeaders, interruptResponse: false });
            sendTyped(relay, inputTextId(), 'Add milk to my list');
            await until(() => responseCreates(relay).length === 1, 'typed create sent');
            clock.runTo(clock.now() + 10_100);
            await settle(liveSockets);
            const id = inputTextId();
            sendTyped(relay, id, 'Add eggs');
            await until(() => responseCreates(relay).length === 2, 'next typed create sent');

            // Either create may have produced this untagged reply.
            audioReply(relay, 'resp_late', 'Milk added.');
            relay.sendUpstream(completedToolResponse('call_late', VOICE_TOOL_ASK_JARVIS, { request: 'Add milk' }, 'resp_late'));
            await settle(liveSockets);
            expect(targetedCancels(relay).map(c => c.response_id)).toContain('resp_late');
            expect(piInputs).toEqual([]);
            expect(writes.filter(w => w.role === 'jarvis')).toEqual([]);
            expect(logs.join('\n')).toContain('voice.response_ownership_uncertain');
            expect(relay.browser.readyState).toBe(WebSocket.OPEN);

            // Once the window has passed, a Send is answered normally and Send was never blocked.
            clock.runTo(clock.now() + 10_100);
            await settle(liveSockets);
            sendTyped(relay, inputTextId(), 'Add bread');
            await until(() => responseCreates(relay).length === 3, 'clean typed create sent');
            audioReply(relay, 'resp_bread', 'Bread added.');
            await until(() => writes.some(w => w.text === 'Bread added.'), 'clean reply saved');
            expect(piInputs).toEqual([]);
          });

          it('with no echo seen, an abandoned create answering late with nothing else waiting is heard as before', async () => {
            const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
            const relay = await startRelay(storeFor('818', writes), {
              async *stream() { yield 'Done.'; },
            }, undefined, { headers: windowsHeaders, interruptResponse: false });
            sendTyped(relay, inputTextId(), 'Add milk to my list');
            await until(() => responseCreates(relay).length === 1, 'typed create sent');
            clock.runTo(clock.now() + 10_100);
            await settle(liveSockets);
            audioReply(relay, 'resp_late', 'Milk added.');
            await settle(liveSockets);
            expect(targetedCancels(relay)).toEqual([]);
          });

          describe('with the provider\'s tag echo verified in advance', () => {
            const verified = { headers: windowsHeaders, interruptResponse: false, metadataEchoVerified: true };

            it('binds a first tagged reply to its typed turn at once', async () => {
              const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
              const relay = await startRelay(storeFor('823', writes), {
                async *stream() { yield 'Done.'; },
              }, undefined, verified);
              sendTyped(relay, inputTextId(), 'Add milk to my list');
              await until(() => responseCreates(relay).length === 1, 'typed create sent');
              audioReply(relay, 'resp_typed', 'Milk added.', 0);
              await until(() => writes.some(w => w.text === 'Milk added.'), 'first typed reply saved');
              expect(targetedCancels(relay)).toEqual([]);
            });

            it('answers speech racing the first typed create with the speech\'s own words, without waiting for an echo', async () => {
              const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
              const piInputs: string[] = [];
              const logs: string[] = [];
              const relay = await startRelay(storeFor('824', writes), {
                async *stream(input) { piInputs.push(input.text); yield 'Done.'; },
              }, logs, verified);
              sendTyped(relay, inputTextId(), 'Add milk to my list');
              await until(() => responseCreates(relay).length === 1, 'typed create sent');
              relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
              await speakTurn(relay, 'item_cut', 'No, add eggs');
              relay.sendUpstream({ type: 'response.created', response: { id: 'resp_vad' } });
              relay.sendUpstream(completedToolResponse('call_v', VOICE_TOOL_ASK_JARVIS, { request: 'x' }, 'resp_vad'));
              await until(() => piInputs.length === 1, 'speech tool call reached PI');
              expect(piInputs).toEqual(['No, add eggs']);
              expect(targetedCancels(relay)).toEqual([]);
              expect(logs.join('\n')).not.toContain('voice.response_ownership_uncertain');
              await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_v'), 'speech tool output');

              // The typed create's own tagged response still answers the typed turn and never reaches PI.
              createdFor(relay, 0, 'resp_typed');
              await settle(liveSockets);
              expect(piInputs).toEqual(['No, add eggs']);
              expect(relay.browser.readyState).toBe(WebSocket.OPEN);
            });

            it('falls back to unknown attribution when a create goes unanswered in a call that never saw a tag', async () => {
              const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
              const piInputs: string[] = [];
              const relay = await startRelay(storeFor('825', writes), {
                async *stream(input) { piInputs.push(input.text); yield 'Done.'; },
              }, undefined, verified);
              sendTyped(relay, inputTextId(), 'Add milk to my list');
              await until(() => responseCreates(relay).length === 1, 'typed create sent');
              clock.runTo(clock.now() + 10_100);
              await settle(liveSockets);
              sendTyped(relay, inputTextId(), 'Add eggs');
              await until(() => responseCreates(relay).length === 2, 'next typed create sent');

              // Neither create was ever echoed, so this untagged reply and its tool call cannot be attributed.
              audioReply(relay, 'resp_late', 'Milk added.');
              relay.sendUpstream(completedToolResponse('call_late', VOICE_TOOL_ASK_JARVIS, { request: 'Add milk' }, 'resp_late'));
              await settle(liveSockets);
              expect(targetedCancels(relay).map(c => c.response_id)).toContain('resp_late');
              expect(piInputs).toEqual([]);
              expect(writes.filter(w => w.role === 'jarvis')).toEqual([]);
            });

            it('sends exactly one notice per abandoned typed turn by stored id, and a stale tagged reply adds none', async () => {
              const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
              const piInputs: string[] = [];
              const relay = await startRelay(storeFor('826', writes), {
                async *stream(input) { piInputs.push(input.text); yield 'Done.'; },
              }, undefined, verified);
              sendTyped(relay, inputTextId(), 'Add milk to my list');
              await until(() => receipts(relay).length === 1, 'first receipt');
              clock.runTo(clock.now() + 10_100);
              await settle(liveSockets);
              sendTyped(relay, inputTextId(), 'Add eggs');
              await until(() => receipts(relay).length === 2, 'second receipt');
              relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
              await speakTurn(relay, 'item_cut', 'No, add bread');
              audioReply(relay, 'resp_unknown', 'Bread added.');
              relay.sendUpstream(completedToolResponse('call_u', VOICE_TOOL_ASK_JARVIS, { request: 'x' }, 'resp_unknown'));
              await settle(liveSockets);

              // The first create's own response finally shows up, tagged: it is stale and answers nobody.
              createdFor(relay, 0, 'resp_stale');
              await settle(liveSockets);
              clock.runTo(clock.now() + 10_100);
              await settle(liveSockets);

              const [first, second] = receipts(relay) as Array<{ messageId: string }>;
              expect(unavailables(relay)).toEqual([
                { type: 'jarvis.voice.reply.unavailable', messageId: first!.messageId, reason: 'timeout' },
                { type: 'jarvis.voice.reply.unavailable', messageId: second!.messageId, reason: 'ambiguous' },
              ]);
              expect(targetedCancels(relay).map(c => c.response_id)).toEqual(expect.arrayContaining(['resp_unknown', 'resp_stale']));
              expect(piInputs).toEqual([]);
              expect(relay.browser.readyState).toBe(WebSocket.OPEN);
            });

            describe('a typed create that speech raced, with the provider\'s answer early, late or missing', () => {
              const refusal = (relay: Relay, token: string) => relay.upstreamSockets[0]!.send(JSON.stringify({
                type: 'error',
                error: {
                  type: 'invalid_request_error', code: 'conversation_already_has_active_response',
                  message: 'Active response in progress', event_id: token,
                },
              }));
              const speechAudio = (relay: Relay, id: string, transcript: string) => {
                relay.sendUpstream({ type: 'response.output_audio.delta', response_id: id, delta: Buffer.alloc(64, 3).toString('base64') });
                relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: id, transcript });
              };
              const raceTypedCreate = async (sessionId: string, logs: string[], piInputs: string[]) => {
                const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
                const relay = await startRelay(storeFor(sessionId, writes), {
                  async *stream(input) { piInputs.push(input.text); yield 'Done.'; },
                }, logs, verified);
                sendTyped(relay, inputTextId(), 'Add milk to my list');
                await until(() => responseCreates(relay).length === 1, 'typed create sent');
                relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
                await speakTurn(relay, 'item_cut', 'No, add eggs');
                relay.sendUpstream({ type: 'response.created', response: { id: 'resp_vad' } });
                return { relay, writes };
              };

              it('releases the claim on the provider\'s refusal at once, sends the create once after the speech response and binds its reply to the typed turn only', async () => {
                const logs: string[] = [];
                const piInputs: string[] = [];
                const { relay, writes } = await raceTypedCreate('827', logs, piInputs);
                refusal(relay, tagOf(relay, 0));
                await settle(liveSockets);

                // The refusal cleared the 10 second wait: nothing is abandoned, released or sent while the speech plays.
                clock.runTo(clock.now() + 10_100);
                await settle(liveSockets);
                expect(logs.join('\n')).not.toContain('voice.response_create_unanswered');
                expect(logs.join('\n')).not.toContain('voice.response_create_released');
                expect(responseCreates(relay)).toHaveLength(1);

                speechAudio(relay, 'resp_vad', 'Eggs added.');
                relay.sendUpstream({ type: 'response.done', response: { id: 'resp_vad', status: 'completed' } });
                await until(() => responseCreates(relay).length === 2, 'typed create sent again after the speech response');
                expect(tagOf(relay, 1)).not.toBe(tagOf(relay, 0));
                audioReply(relay, 'resp_typed', 'Milk added.', 1);
                await until(() => writes.some(w => w.text === 'Milk added.'), 'typed reply saved');

                // A delayed second refusal of the first create is ignored, and nothing was dispatched twice.
                refusal(relay, tagOf(relay, 0));
                await settle(liveSockets);
                expect(responseCreates(relay)).toHaveLength(2);
                expect(writes.filter(w => w.role === 'jarvis').map(w => w.text)).toEqual(['Eggs added.', 'Milk added.']);
                expect(targetedCancels(relay)).toEqual([]);
                expect(unavailables(relay)).toEqual([]);
                expect(piInputs).toEqual([]);
                expect(relay.browser.readyState).toBe(WebSocket.OPEN);
              });

              it('sends a refused create at once when the refusal arrives after the speech response already ended', async () => {
                const logs: string[] = [];
                const piInputs: string[] = [];
                const { relay, writes } = await raceTypedCreate('828', logs, piInputs);
                speechAudio(relay, 'resp_vad', 'Eggs added.');
                relay.sendUpstream({ type: 'response.done', response: { id: 'resp_vad', status: 'completed' } });
                await settle(liveSockets);
                expect(responseCreates(relay)).toHaveLength(1);

                refusal(relay, tagOf(relay, 0));
                await until(() => responseCreates(relay).length === 2, 'typed create sent again without waiting for another event');
                audioReply(relay, 'resp_typed', 'Milk added.', 1);
                await until(() => writes.some(w => w.text === 'Milk added.'), 'typed reply saved');
                expect(writes.filter(w => w.role === 'jarvis').map(w => w.text)).toEqual(['Eggs added.', 'Milk added.']);
                expect(responseCreates(relay)).toHaveLength(2);
                expect(logs.join('\n')).not.toContain('voice.response_create_unanswered');
                expect(unavailables(relay)).toEqual([]);
                expect(piInputs).toEqual([]);
              });

              it('waits for the refusing response\'s terminal when the refusal comes before that response is created', async () => {
                const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
                const relay = await startRelay(storeFor('831', writes), {
                  async *stream() { yield 'Done.'; },
                }, undefined, verified);
                sendTyped(relay, inputTextId(), 'Add milk to my list');
                await until(() => responseCreates(relay).length === 1, 'typed create sent');
                relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
                await speakTurn(relay, 'item_cut', 'No, add eggs');
                refusal(relay, tagOf(relay, 0));
                await settle(liveSockets);
                // The response that caused the refusal is not known yet: sending now would be refused again.
                expect(responseCreates(relay)).toHaveLength(1);

                relay.sendUpstream({ type: 'response.created', response: { id: 'resp_vad' } });
                speechAudio(relay, 'resp_vad', 'Eggs added.');
                await settle(liveSockets);
                expect(responseCreates(relay)).toHaveLength(1);
                relay.sendUpstream({ type: 'response.done', response: { id: 'resp_vad', status: 'completed' } });
                await until(() => responseCreates(relay).length === 2, 'typed create sent after the speech response');
                audioReply(relay, 'resp_typed', 'Milk added.', 1);
                await until(() => writes.some(w => w.text === 'Milk added.'), 'typed reply saved');
                expect(writes.filter(w => w.role === 'jarvis').map(w => w.text)).toEqual(['Eggs added.', 'Milk added.']);
                expect(responseCreates(relay)).toHaveLength(2);
                expect(unavailables(relay)).toEqual([]);
              });

              it('does not release the create on the speech response\'s terminal alone: a late tagged echo still answers the typed turn, with no second create', async () => {
                const logs: string[] = [];
                const piInputs: string[] = [];
                const { relay, writes } = await raceTypedCreate('829', logs, piInputs);
                speechAudio(relay, 'resp_vad', 'Eggs added.');
                relay.sendUpstream({ type: 'response.done', response: { id: 'resp_vad', status: 'completed' } });
                await until(() => writes.some(w => w.text === 'Eggs added.'), 'speech reply saved');
                clock.runTo(clock.now() + 4_000);
                await settle(liveSockets);
                expect(responseCreates(relay)).toHaveLength(1);
                expect(unavailables(relay)).toEqual([]);
                expect(logs.join('\n')).not.toContain('voice.response_create_released');

                // The echo arrives well after the terminal. It belongs to the typed turn, whose claim was kept.
                audioReply(relay, 'resp_typed', 'Milk added.', 0);
                await until(() => writes.some(w => w.text === 'Milk added.'), 'typed reply saved');
                clock.runTo(clock.now() + 20_000);
                await settle(liveSockets);
                expect(responseCreates(relay)).toHaveLength(1);
                expect(writes.filter(w => w.role === 'jarvis').map(w => w.text)).toEqual(['Eggs added.', 'Milk added.']);
                expect(targetedCancels(relay)).toEqual([]);
                expect(unavailables(relay)).toEqual([]);
                expect(piInputs).toEqual([]);

                sendTyped(relay, inputTextId(), 'Add bread');
                await until(() => responseCreates(relay).length === 2, 'the next Send is dispatched once');
              });

              it('keeps the 10 second wait for silence: with neither echo nor refusal the create is released once, and a later echo binds nothing', async () => {
                const logs: string[] = [];
                const piInputs: string[] = [];
                const { relay, writes } = await raceTypedCreate('830', logs, piInputs);
                speechAudio(relay, 'resp_vad', 'Eggs added.');
                relay.sendUpstream({ type: 'response.done', response: { id: 'resp_vad', status: 'completed' } });
                await until(() => writes.some(w => w.text === 'Eggs added.'), 'speech reply saved');
                clock.runTo(clock.now() + 9_900);
                await settle(liveSockets);
                expect(unavailables(relay)).toEqual([]);

                clock.runTo(clock.now() + 200);
                await settle(liveSockets);
                const messageId = (receipts(relay)[0] as { messageId: string }).messageId;
                expect(unavailables(relay)).toEqual([{ type: 'jarvis.voice.reply.unavailable', messageId, reason: 'timeout' }]);
                expect(responseCreates(relay)).toHaveLength(1);

                createdFor(relay, 0, 'resp_late');
                await settle(liveSockets);
                expect(targetedCancels(relay).map(c => c.response_id)).toEqual(['resp_late']);
                expect(unavailables(relay)).toHaveLength(1);
                expect(writes.filter(w => w.role === 'jarvis').map(w => w.text)).toEqual(['Eggs added.']);
                expect(piInputs).toEqual([]);
                relay.sendUpstream({ type: 'response.cancelled', response: { id: 'resp_late' } });
                sendTyped(relay, inputTextId(), 'Add bread');
                await until(() => responseCreates(relay).length === 2, 'the next Send is accepted once');
                expect(responseCreates(relay)).toHaveLength(2);
              });
            });
          });

          const unavailables = (relay: Relay) =>
            relay.received.filter(e => e.type === 'jarvis.voice.reply.unavailable');

          it('tells Dan once, after the accepted receipt, that a saved typed turn timed out unanswered, and keeps the session usable', async () => {
            const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
            const relay = await startRelay(storeFor('819', writes), {
              async *stream() { yield 'Done.'; },
            }, undefined, { headers: windowsHeaders, interruptResponse: false });
            const id = inputTextId();
            sendTyped(relay, id, 'Add milk to my list');
            await until(() => receipts(relay).length === 1, 'receipt');
            expect(unavailables(relay)).toEqual([]);
            clock.runTo(clock.now() + 10_100);
            await settle(liveSockets);
            const messageId = (receipts(relay)[0] as { messageId: string }).messageId;
            expect(unavailables(relay)).toEqual([{ type: 'jarvis.voice.reply.unavailable', messageId, reason: 'timeout' }]);
            expect(voiceReplyUnavailableSchema.safeParse(unavailables(relay)[0]).success).toBe(true);
            expect(relay.received.findIndex(e => e.type === 'jarvis.voice.reply.unavailable'))
              .toBeGreaterThan(relay.received.findIndex(e => e.type === 'jarvis.voice.input_text.receipt'));

            // A replayed receipt is the accepted receipt again, never a second signal.
            sendTyped(relay, id, 'Add milk to my list');
            await until(() => receipts(relay).length === 2, 'replayed receipt');
            await settle(liveSockets);
            expect(unavailables(relay)).toHaveLength(1);

            // The same session keeps working and the stored turn is not replayed.
            sendTyped(relay, inputTextId(), 'Add eggs');
            await until(() => responseCreates(relay).length === 2, 'next typed create sent');
            audioReply(relay, 'resp_eggs', 'Eggs added.', 1);
            await until(() => writes.some(w => w.text === 'Eggs added.'), 'next reply saved');
            expect(unavailables(relay)).toHaveLength(1);
            expect(relay.browser.readyState).toBe(WebSocket.OPEN);
          });

          it('sends nothing to the model before the typed turn is stored, and the no-reply signal never precedes the receipt', async () => {
            const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
            const store = storeFor('820', writes) as unknown as { addMessage: (input: never) => Promise<unknown> };
            const addMessage = store.addMessage.bind(store);
            let release!: () => void;
            const gate = new Promise<void>(resolve => { release = resolve; });
            store.addMessage = async (input: never) => { await gate; return addMessage(input); };
            const relay = await startRelay(store as unknown as ConversationStore, {
              async *stream() { yield 'Done.'; },
            }, undefined, { headers: windowsHeaders, interruptResponse: false });
            sendTyped(relay, inputTextId(), 'Add milk to my list');
            await settle(liveSockets);
            clock.runTo(clock.now() + 10_100);
            await settle(liveSockets);
            expect(responseCreates(relay)).toHaveLength(0);
            expect(typedItems(relay)).toHaveLength(0);
            expect(receipts(relay)).toEqual([]);
            expect(unavailables(relay)).toEqual([]);

            release();
            await until(() => responseCreates(relay).length === 1, 'typed create sent after the save');
            await until(() => receipts(relay).length === 1, 'receipt after the save');
            clock.runTo(clock.now() + 10_100);
            await until(() => unavailables(relay).length === 1, 'signal after the receipt');
            const types = relay.received.map(e => e.type);
            expect(types.indexOf('jarvis.voice.input_text.receipt')).toBeLessThan(types.indexOf('jarvis.voice.reply.unavailable'));
            expect((unavailables(relay)[0] as { messageId: string }).messageId)
              .toBe((receipts(relay)[0] as { messageId: string }).messageId);
          });

          it('tells Dan an ambiguous typed turn got no reply, for the typed turn only', async () => {
            const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
            const piInputs: string[] = [];
            const relay = await startRelay(storeFor('821', writes), {
              async *stream(input) { piInputs.push(input.text); yield 'Done.'; },
            }, undefined, { headers: windowsHeaders, interruptResponse: false });
            sendTyped(relay, inputTextId(), 'Add milk to my list');
            await until(() => receipts(relay).length === 1, 'receipt');
            relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
            await speakTurn(relay, 'item_cut', 'No, add eggs');
            audioReply(relay, 'resp_unknown', 'Eggs added.');
            await settle(liveSockets);
            const messageId = (receipts(relay)[0] as { messageId: string }).messageId;
            expect(unavailables(relay)).toEqual([{ type: 'jarvis.voice.reply.unavailable', messageId, reason: 'ambiguous' }]);
            clock.runTo(clock.now() + 10_100);
            await settle(liveSockets);
            expect(unavailables(relay)).toHaveLength(1);
            expect(piInputs).toEqual([]);
          });

          it('never signals an answered turn, an interrupted turn or a turn whose reply is still arriving', async () => {
            const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
            const relay = await startRelay(storeFor('822', writes), {
              async *stream() { yield 'Done.'; },
            }, undefined, { headers: windowsHeaders, interruptResponse: true });
            sendTyped(relay, inputTextId(), 'Hello');
            await until(() => responseCreates(relay).length === 1, 'hello create sent');
            audioReply(relay, 'resp_hello', 'Hi.', 0);
            await until(() => writes.some(w => w.text === 'Hi.'), 'hello reply saved');
            sendTyped(relay, inputTextId(), 'Add milk to my list');
            await until(() => responseCreates(relay).length === 2, 'typed create sent');
            // Dan speaks over it: the create is superseded on purpose.
            relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
            await speakTurn(relay, 'item_over', 'Never mind');
            clock.runTo(clock.now() + 10_100);
            await settle(liveSockets);
            expect(unavailables(relay)).toEqual([]);
            expect(relay.browser.readyState).toBe(WebSocket.OPEN);
          });

          it('with the echo proven, a late tagged reply of an abandoned create is cancelled and the next Send is answered at once', async () => {
            const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
            const relay = await startRelay(storeFor('817', writes), {
              async *stream() { yield 'Done.'; },
            }, undefined, { headers: windowsHeaders, interruptResponse: false });
            sendTyped(relay, inputTextId(), 'Hello');
            await until(() => responseCreates(relay).length === 1, 'hello create sent');
            audioReply(relay, 'resp_hello', 'Hi.', 0);
            await until(() => writes.some(w => w.text === 'Hi.'), 'hello reply saved');
            sendTyped(relay, inputTextId(), 'Add milk to my list');
            await until(() => responseCreates(relay).length === 2, 'typed create sent');
            clock.runTo(clock.now() + 10_100);
            await settle(liveSockets);
            sendTyped(relay, inputTextId(), 'Add eggs');
            await until(() => responseCreates(relay).length === 3, 'next typed create sent');

            createdFor(relay, 1, 'resp_late');
            await settle(liveSockets);
            expect(targetedCancels(relay).map(c => c.response_id)).toContain('resp_late');
            audioReply(relay, 'resp_eggs', 'Eggs added.', 2);
            await until(() => writes.some(w => w.text === 'Eggs added.'), 'next reply saved');
          });

          it('releases a typed create that is never answered after 10 seconds, so the next Send is accepted and PI never gets the typed words', async () => {
            const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
            const piInputs: string[] = [];
            const logs: string[] = [];
            const relay = await startRelay(storeFor('811', writes), {
              async *stream(input) { piInputs.push(input.text); yield 'Done.'; },
            }, logs, { headers: windowsHeaders, interruptResponse: false });
            sendTyped(relay, inputTextId(), 'Add milk to my list');
            await until(() => responseCreates(relay).length === 1, 'typed create sent');

            clock.runTo(clock.now() + 10_100);
            await settle(liveSockets);
            expect(responseCreates(relay)).toHaveLength(1);
            expect(logs.join('\n')).toContain('voice.response_create_released');

            // Send is no longer busy, and nothing replays the earlier text.
            const id = inputTextId();
            sendTyped(relay, id, 'Add eggs');
            await until(() => receipts(relay).length === 2, 'second receipt');
            expect(receipts(relay)[1]).toMatchObject({ clientMessageId: id, status: 'accepted' });
            await until(() => responseCreates(relay).length === 2, 'next typed create sent');
            expect(sentTexts(relay)).toEqual(['Add milk to my list', 'Add eggs']);
            audioReply(relay, 'resp_eggs', 'Eggs added.', 1);
            await until(() => writes.some(w => w.text === 'Eggs added.'), 'reply saved');

            // A later spoken tool call runs PI with the spoken words only.
            relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
            await speakTurn(relay, 'item_later', 'And bread');
            relay.sendUpstream({ type: 'response.created', response: { id: 'resp_vad' } });
            relay.sendUpstream(completedToolResponse('call_b', VOICE_TOOL_ASK_JARVIS, { request: 'x' }, 'resp_vad'));
            await until(() => piInputs.length === 1, 'speech tool call reached PI');
            expect(piInputs).toEqual(['And bread']);
            expect(relay.browser.readyState).toBe(WebSocket.OPEN);
          });

          it('ignores a late conversation_already_has_active_response for a create it had given up on', async () => {
            const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
            const piInputs: string[] = [];
            const relay = await startRelay(storeFor('812', writes), {
              async *stream(input) { piInputs.push(input.text); yield 'Done.'; },
            }, undefined, { headers: windowsHeaders, interruptResponse: false });
            sendTyped(relay, inputTextId(), 'Add milk to my list');
            await until(() => responseCreates(relay).length === 1, 'typed create sent');
            const abandoned = tagOf(relay, 0);
            clock.runTo(clock.now() + 10_100);
            await settle(liveSockets);

            relay.upstreamSockets[0]!.send(JSON.stringify({
              type: 'error',
              error: {
                type: 'invalid_request_error', code: 'conversation_already_has_active_response',
                message: 'Active response in progress', event_id: abandoned,
              },
            }));
            await settle(liveSockets);
            expect(relay.browser.readyState).toBe(WebSocket.OPEN);
            sendTyped(relay, inputTextId(), 'Add eggs');
            await until(() => responseCreates(relay).length === 2, 'next typed create sent');
            audioReply(relay, 'resp_eggs', 'Eggs added.', 1);
            await until(() => writes.some(w => w.text === 'Eggs added.'), 'reply saved');
            expect(relay.browser.readyState).toBe(WebSocket.OPEN);
            expect(piInputs).toEqual([]);
          });

          it('ignores a late conversation_already_has_active_response that names no create, without closing the call', async () => {
            const piInputs: string[] = [];
            const relay = await startRelay(storeFor('813', []), {
              async *stream(input) { piInputs.push(input.text); yield 'Done.'; },
            }, undefined, { headers: windowsHeaders, interruptResponse: false });
            sendTyped(relay, inputTextId(), 'Add milk to my list');
            await until(() => responseCreates(relay).length === 1, 'typed create sent');
            clock.runTo(clock.now() + 10_100);
            await settle(liveSockets);

            relay.upstreamSockets[0]!.send(JSON.stringify({
              type: 'error',
              error: { type: 'invalid_request_error', code: 'conversation_already_has_active_response', message: 'Active response in progress' },
            }));
            await settle(liveSockets);
            expect(relay.browser.readyState).toBe(WebSocket.OPEN);
            expect(responseCreates(relay)).toHaveLength(1);
            expect(piInputs).toEqual([]);
          });

          it('with no tag echo, keeps the typed constraint for the repeated spoken request and runs no tool from the set-aside reply', async () => {
            const inputs: ConversationAgentInput[] = [];
            const relay = await startRelay(storeFor('814', []), {
              async *stream(input) { inputs.push(input); yield 'Done.'; },
            }, undefined, { headers: windowsHeaders, interruptResponse: false });
            const typedText = 'Keep it under two hours and not on Friday.';
            sendTyped(relay, inputTextId(), typedText);
            await until(() => responseCreates(relay).length === 1, 'typed create sent');
            relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
            await speakTurn(relay, 'item_book', 'Book the offsite');

            // The untagged response may answer either turn, so its tool call, even one carrying the typed words, runs nothing.
            relay.sendUpstream({ type: 'response.created', response: { id: 'resp_unknown' } });
            relay.sendUpstream(completedToolResponse('call_u', VOICE_TOOL_ASK_JARVIS, { request: typedText }, 'resp_unknown'));
            await settle(liveSockets);
            expect(inputs).toHaveLength(0);
            expect(targetedCancels(relay).map(c => c.response_id)).toContain('resp_unknown');

            // Dan repeats once the window has passed: PI runs from the relay's own record of that turn, with the typed words as context.
            clock.runTo(clock.now() + 10_100);
            await settle(liveSockets);
            await speakTurn(relay, 'item_book_2', 'Book the offsite');
            relay.sendUpstream({ type: 'response.created', response: { id: 'resp_vad' } });
            relay.sendUpstream(completedToolResponse('call_v', VOICE_TOOL_ASK_JARVIS, { request: 'x' }, 'resp_vad'));
            await until(() => inputs.length === 1, 'repeated speech reached PI');
            expect(inputs[0]!.text).toBe('Book the offsite');
            expect(inputs[0]!.voiceConversationContext).toContain(`Dan: ${typedText}`);

            // A replayed call from the set-aside response still runs nothing.
            relay.sendUpstream(completedToolResponse('call_u', VOICE_TOOL_ASK_JARVIS, { request: typedText }, 'resp_unknown'));
            await settle(liveSockets);
            expect(inputs).toHaveLength(1);
            expect(relay.browser.readyState).toBe(WebSocket.OPEN);
          });
        });

        it('cancels a response created after the 10 second watchdog by ID, without binding it or holding back what follows', async () => {
          const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
          const logs: string[] = [];
          const relay = await startWithResumeInFlight('804', writes, logs);
          clock.runTo(clock.now() + 10_100);
          await settle(liveSockets);
          expect(logs.join('\n')).toContain('voice.response_create_unanswered');

          // Nothing is outstanding any more, so Dan's typed reply goes out at once.
          sendTyped(relay, inputTextId(), 'Add eggs');
          await until(() => responseCreates(relay).length === 3, 'typed create sent after the watchdog');
          createdFor(relay, 1, 'resp_late');
          await until(() => targetedCancels(relay).length === 1, 'late response cancelled by id');
          expect(targetedCancels(relay)[0]).toMatchObject({ response_id: 'resp_late' });
          relay.sendUpstream({ type: 'response.output_audio.delta', response_id: 'resp_late', delta: Buffer.alloc(64, 5).toString('base64') });
          relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: 'resp_late', transcript: 'Late stale answer' });
          relay.sendUpstream({ type: 'response.done', response: { id: 'resp_late', status: 'cancelled' } });
          relay.sendUpstream({ type: 'response.done', response: { id: 'resp_late', status: 'cancelled' } });
          await settle(liveSockets);
          expect(responseCreates(relay)).toHaveLength(3);

          audioReply(relay, 'resp_eggs', 'Eggs added.', 2);
          await until(() => writes.some(w => w.text === 'Eggs added.'), 'typed reply saved');
          expect(writes.filter(w => w.role === 'jarvis').map(w => w.text)).toEqual(['Eggs added.']);

          relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
          await speakTurn(relay, 'item_after', 'And bread?');
          audioReply(relay, 'resp_bread', 'Bread noted.');
          await until(() => writes.some(w => w.text === 'Bread noted.'), 'spoken follow-up saved');
          expect(relay.browser.readyState).toBe(WebSocket.OPEN);
        });
      });
    });

    it('Home restricted frames never take a typed turn, even with an origin and a mail selection', async () => {
      const relay = await startRelay(storeFor('800'), { async *stream() { yield 'unused'; } }, undefined, {
        headers: { ...windowsHeaders, 'x-jarvis-home-briefing': '1' },
      });
      relay.app.mailService = { google: {} as never };
      const id = inputTextId();
      relay.browser.send(JSON.stringify({
        type: 'jarvis.voice.input_text',
        clientMessageId: id,
        text: 'Summarise this',
        windowsOrigin: { sessionId: crypto.randomUUID(), surface: 'desktop' },
        mailSelection: { accountId: 'account', threadId: 'thread', messageId: 'syntheticPrivateMailId', revision: 'v1' },
      }));
      await until(() => receipts(relay).length === 1, 'home receipt');
      expect(receipts(relay)[0]).toEqual({
        type: 'jarvis.voice.input_text.receipt', clientMessageId: id, status: 'rejected', reason: 'unavailable',
      });
      await settle(liveSockets);
      expect(typedItems(relay)).toEqual([]);
      expect(responseCreates(relay)).toHaveLength(0);
      expect(relay.browser.readyState).toBe(WebSocket.OPEN);
    });

    it('with interruptResponse on, cancels a running tool once without a delayed side effect', async () => {
      const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
      const piInputs: ConversationAgentInput[] = [];
      let releasePi!: () => void;
      let piStarted = false;
      const piGate = new Promise<void>(resolve => { releasePi = resolve; });
      const relay = await startRelay(storeFor('752', writes), {
        async *stream(input) { piInputs.push(input); piStarted = true; await piGate; yield 'Sent.'; },
      }, undefined, { headers: windowsHeaders });
      sendTyped(relay, inputTextId(), 'Send the report');
      await until(() => receipts(relay).length === 1, 'first receipt');
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_report' } });
      relay.sendUpstream(completedToolResponse('call_report', VOICE_TOOL_ASK_JARVIS, { request: 'x' }, 'resp_report'));
      await until(() => piStarted, 'tool running');

      const second = inputTextId();
      sendTyped(relay, second, 'Stop, do not send it');
      await until(() => receipts(relay).length === 2, 'second receipt');
      expect(receipts(relay)[1]).toMatchObject({ clientMessageId: second, status: 'accepted' });
      releasePi();
      await settle(liveSockets);
      expect(functionOutputs(relay.upstreamEvents).filter(o => o.callId === 'call_report')).toHaveLength(1);
      expect(piInputs).toHaveLength(1);
      expect(writes.filter(w => w.role === 'dan').map(w => w.text)).toEqual(['Send the report', 'Stop, do not send it']);
    });

    it('with interruptResponse on, still refuses typed text during mic speech or while a spoken turn awaits its reply', async () => {
      const relay = await startRelay(storeFor('753'), { async *stream() { yield 'unused'; } }, undefined, {
        headers: windowsHeaders,
      });
      const expectBusy = async () => {
        const before = receipts(relay).length;
        sendTyped(relay, inputTextId(), 'Typed over speech');
        await until(() => receipts(relay).length > before, 'busy receipt');
        expect(receipts(relay).at(-1)).toMatchObject({ status: 'rejected', reason: 'busy' });
      };
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_mic' });
      await settle(liveSockets);
      await expectBusy();
      await relay.commitTurn('item_mic');
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Hello' });
      await expectBusy();
      expect(typedItems(relay)).toEqual([]);
    });
  });

  describe.each([
    { scope: 'windows', interruptResponse: true },
    { scope: 'windows', interruptResponse: false },
    { scope: 'iphone', interruptResponse: true },
    { scope: 'iphone', interruptResponse: false },
  ] as const)('typed Send after abandoned spoken input (build 254): $scope scope, interruptResponse $interruptResponse', ({ scope, interruptResponse }) => {
    type Relay = Awaited<ReturnType<typeof startRelay>>;
    const quiet: Parameters<typeof startRelay>[1] = { async *stream() { yield 'unused'; } };
    const start = (id: string, options: {
      pi?: Parameters<typeof startRelay>[1];
      logs?: string[];
      writes?: Array<{ id: string; role: string; text: string; model: string | null }>;
      metadataEchoVerified?: boolean;
    } = {}) => startRelay(storeFor(`${scope}-${id}`, options.writes), options.pi ?? quiet, options.logs, {
      headers: scope === 'windows' ? windowsHeaders : iphoneHeaders,
      interruptResponse,
      ...(options.metadataEchoVerified ? { metadataEchoVerified: true } : {}),
    });
    const send = async (relay: Relay, text: string) => {
      const before = receipts(relay).length;
      sendTyped(relay, inputTextId(), text);
      await until(() => receipts(relay).length > before, 'typed receipt');
      return receipts(relay).at(-1);
    };
    const idleFor = async (ms: number) => {
      clock.runTo(clock.now() + ms);
      await settle(liveSockets);
    };
    // A live microphone: a frame every two seconds is well inside the gap that would show the client stopped sending.
    const streamFor = async (relay: Relay, ms: number) => {
      for (let elapsed = 0; elapsed < ms; elapsed += 2_000) {
        audioFrame(relay);
        await settle(liveSockets);
        await idleFor(Math.min(2_000, ms - elapsed));
      }
    };
    const busyReasons = (logs: string[]) => logs
      .flatMap(chunk => chunk.split('\n').filter(Boolean))
      .map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(record => record.msg === 'voice.typed_input' && record.outcome === 'busy')
      .map(record => record.busyReason);
    const micOn = (relay: Relay) => relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));

    const audioFrame = (relay: Relay) => relay.browser.send(JSON.stringify({
      type: 'jarvis.voice.input_audio.append', audio: Buffer.alloc(320, 7).toString('base64'),
    }));
    const asked = (relay: Relay, id: string) => {
      relay.sendUpstream({ type: 'response.created', response: { id: `resp_${id}` } });
      relay.sendUpstream(completedToolResponse(`call_${id}`, VOICE_TOOL_ASK_JARVIS, { request: 'x' }, `resp_${id}`));
      return until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === `call_${id}`), `tool output ${id}`);
    };

    it('refuses typed text for as long as speech is open and audio keeps arriving, and takes it when the provider closes that speech', async () => {
      const logs: string[] = [];
      const relay = await start('open', { logs });
      micOn(relay);
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_long' });
      await settle(liveSockets);
      for (let minute = 0; minute < 3; minute += 1) {
        // A live mic keeps streaming, so no amount of time makes the open speech Dan's to interrupt.
        await streamFor(relay, 60_000);
        expect(await send(relay, 'Count to 10')).toMatchObject({ status: 'rejected', reason: 'busy' });
      }
      relay.sendUpstream({ type: 'input_audio_buffer.speech_stopped', item_id: 'item_other' });
      await settle(liveSockets);
      expect(await send(relay, 'Count to 10')).toMatchObject({ status: 'rejected', reason: 'busy' });
      expect(typedItems(relay)).toEqual([]);

      relay.sendUpstream({ type: 'input_audio_buffer.speech_stopped', item_id: 'item_long' });
      await settle(liveSockets);
      expect(await send(relay, 'Count to 10')).toMatchObject({ status: 'accepted' });
      expect(typedItems(relay)).toHaveLength(1);
      expect(responseCreates(relay)).toHaveLength(1);
      expect(busyReasons(logs)).toEqual(['mic_input', 'mic_input', 'mic_input', 'mic_input']);
      expect(logs.join('')).not.toContain('Count to 10');
      expect(logs.join('')).not.toContain('releasedStalledSpeech');
    });

    it('never lets the late provider reply of a released spoken turn answer, run PI for or cancel the typed turn that took its place', async () => {
      const piInputs: ConversationAgentInput[] = [];
      const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
      const relay = await start('late', {
        writes, metadataEchoVerified: true,
        pi: { async *stream(input) { piInputs.push(input); yield 'Done.'; } },
      });
      const cancelsById = () => relay.upstreamEvents.filter(e => e.type === 'response.cancel' && typeof e.response_id === 'string')
        .map(e => e.response_id);
      micOn(relay);
      await speakTurn(relay, 'item_s', 'Spoken words');
      await idleFor(10_100);
      expect(await send(relay, 'Count to 10')).toMatchObject({ status: 'accepted' });
      await until(() => responseCreates(relay).length === 1, 'typed create sent');
      const tag = (responseCreates(relay)[0]!.response as { metadata: { jarvis_create: string } }).metadata.jarvis_create;

      // The provider's delayed answer to the spoken turn arrives while the typed create still waits for its own response.
      // With the tag echo verified it carries no tag, so it is the provider's own and can never be taken for the typed reply.
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_s' } });
      relay.sendUpstream({ type: 'response.output_audio.delta', response_id: 'resp_s', delta: Buffer.alloc(64, 3).toString('base64') });
      relay.sendUpstream(completedToolResponse('call_s', VOICE_TOOL_ASK_JARVIS, { request: 'x' }, 'resp_s'));
      await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_s'), 'late tool call answered');
      expect(functionOutputs(relay.upstreamEvents).find(o => o.callId === 'call_s')?.payload).toMatchObject({ ok: false, status: 'uncorrelated_turn' });
      expect(piInputs).toEqual([]);
      expect(cancelsById()).toEqual([]);

      // The typed turn's own tagged reply is still saved once and the typed words never reach PI.
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_b', metadata: { jarvis_create: tag } } });
      relay.sendUpstream({ type: 'response.output_audio.delta', response_id: 'resp_b', delta: Buffer.alloc(64, 3).toString('base64') });
      relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: 'resp_b', transcript: 'One, two, three.' });
      relay.sendUpstream({ type: 'response.done', response: { id: 'resp_b', status: 'completed' } });
      await until(() => writes.some(w => w.role === 'jarvis' && w.text === 'One, two, three.'), 'typed reply saved');
      await settle(liveSockets);
      expect(writes.filter(w => w.role === 'jarvis').map(w => w.text)).toEqual(['One, two, three.']);
      expect(cancelsById()).toEqual([]);
      expect(piInputs).toEqual([]);
      expect(relay.browser.readyState).toBe(WebSocket.OPEN);
    });

    it('takes typed text when the provider never saw speech end because the client stopped streaming, and holds again if that speech resumes', async () => {
      const logs: string[] = [];
      const piInputs: ConversationAgentInput[] = [];
      const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
      const relay = await start('stalled', { logs, writes, pi: { async *stream(input) { piInputs.push(input); yield 'Done.'; } } });
      micOn(relay);
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_stuck' });
      await settle(liveSockets);
      await streamFor(relay, 4_000);
      expect(await send(relay, 'Count to 10')).toMatchObject({ status: 'rejected', reason: 'busy' });

      // The client stops sending without muting: nothing tells the provider the speech ended, and nothing ever will.
      await idleFor(900);
      expect(await send(relay, 'Count to 10')).toMatchObject({ status: 'rejected', reason: 'busy' });
      // The same speech resuming is live again with no new speech_started, so the wait starts over.
      audioFrame(relay);
      await settle(liveSockets);
      await idleFor(2_900);
      expect(await send(relay, 'Count to 10')).toMatchObject({ status: 'rejected', reason: 'busy' });
      expect(typedItems(relay)).toEqual([]);

      await idleFor(200);
      expect(await send(relay, 'Count to 10')).toMatchObject({ status: 'accepted' });
      expect(typedItems(relay)).toHaveLength(1);
      expect(busyReasons(logs)).toEqual(['mic_input', 'mic_input', 'mic_input']);
      expect(logs.join('')).toContain('"releasedStalledSpeech":true');
      expect(logs.join('')).not.toContain('Count to 10');
      speakReply(relay, 'resp_typed', 'One, two, three.');
      await until(() => writes.some(w => w.role === 'jarvis' && w.text === 'One, two, three.'), 'typed reply saved');
      expect(piInputs).toEqual([]);

      // Speech that finally commits is still heard and answered, after the typed turn.
      relay.sendUpstream({ type: 'input_audio_buffer.speech_stopped', item_id: 'item_stuck' });
      await relay.commitTurn('item_stuck');
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Real words' });
      await asked(relay, 'stuck');
      expect(piInputs.map(input => input.text)).toEqual(['Real words']);
    });

    const sendWith = async (relay: Relay, text: string, fields: Record<string, unknown>) => {
      const before = receipts(relay).length;
      relay.browser.send(JSON.stringify({ type: 'jarvis.voice.input_text', clientMessageId: inputTextId(), text, ...fields }));
      await until(() => receipts(relay).length > before, 'typed receipt');
      return receipts(relay).at(-1);
    };
    const suspended = { microphoneSuspended: true };
    const upstreamCancels = (relay: Relay) => relay.upstreamEvents.filter(e => e.type === 'response.cancel');

    it('takes typed text at once while the client says its capture is paused, for that Send only, and still answers speech that commits after it', async () => {
      const logs: string[] = [];
      const piInputs: ConversationAgentInput[] = [];
      const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
      const relay = await start('paused', { logs, writes, pi: { async *stream(input) { piInputs.push(input); yield 'Done.'; } } });
      micOn(relay);
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_maps' });
      await settle(liveSockets);
      await streamFor(relay, 2_000);
      // A frame still in flight when the pause began is already ahead of the Send on the socket, so it proves nothing later.
      audioFrame(relay);
      await settle(liveSockets);
      expect(await send(relay, 'Count to 10')).toMatchObject({ status: 'rejected', reason: 'busy' });
      expect(await sendWith(relay, 'Count to 10', { microphoneSuspended: false })).toMatchObject({ status: 'rejected', reason: 'busy' });
      expect(typedItems(relay)).toEqual([]);

      // The Send is on the socket right behind a frame, so the mic still counts as streaming when it is read.
      audioFrame(relay);
      expect(await sendWith(relay, 'Count to 10', suspended)).toMatchObject({ status: 'accepted' });
      expect(typedItems(relay)).toHaveLength(1);
      expect(responseCreates(relay)).toHaveLength(1);
      expect(upstreamCancels(relay)).toEqual([]);
      expect(busyReasons(logs)).toEqual(['mic_input', 'mic_input']);
      expect(logs.join('')).toContain('"releasedSuspendedSpeech":true');
      expect(logs.join('')).not.toContain('releasedStalledSpeech');
      expect(logs.join('')).not.toContain('Count to 10');
      speakReply(relay, 'resp_typed', 'One, two, three.');
      await until(() => writes.some(w => w.role === 'jarvis' && w.text === 'One, two, three.'), 'typed reply saved');
      expect(piInputs).toEqual([]);

      // Capture resumes with the same speech still open: the claim made for the first Send does not carry to the next.
      audioFrame(relay);
      await settle(liveSockets);
      expect(await send(relay, 'Again')).toMatchObject({ status: 'rejected', reason: 'busy' });
      expect(typedItems(relay)).toHaveLength(1);

      // That speech finally commits: it is heard and answered, after the typed turn.
      relay.sendUpstream({ type: 'input_audio_buffer.speech_stopped', item_id: 'item_maps' });
      await relay.commitTurn('item_maps');
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Real words' });
      await asked(relay, 'maps');
      expect(piInputs.map(input => input.text)).toEqual(['Real words']);
    });

    it('does not release speech the client has not said is paused, and ignores a claim that is malformed, unknown or replayed', async () => {
      const logs: string[] = [];
      const relay = await start('claim_edges', { logs });
      micOn(relay);
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_live' });
      await settle(liveSockets);
      audioFrame(relay);
      await settle(liveSockets);
      for (const fields of [{ microphoneSuspended: 'yes' }, { microphoneSuspended: 1 }, { microphoneSuspended: null }, { ...suspended, paused: true }]) {
        expect(await sendWith(relay, 'Count to 10', fields)).toMatchObject({ status: 'rejected', reason: 'invalid' });
      }
      expect(typedItems(relay)).toEqual([]);

      const id = inputTextId();
      const first = await sendWith(relay, 'Count to 10', { ...suspended, clientMessageId: id });
      expect(first).toMatchObject({ status: 'accepted' });
      // A replay of the accepted id makes no second turn, with or without the claim.
      expect(await sendWith(relay, 'Count to 10', { clientMessageId: id })).toEqual(first);
      expect(await sendWith(relay, 'Count to 10', { ...suspended, clientMessageId: id })).toEqual(first);
      expect(typedItems(relay)).toHaveLength(1);
      expect(responseCreates(relay)).toHaveLength(1);
      expect(busyReasons(logs)).toEqual([]);
    });

    // The iPhone client's frames (JarvisCore VoiceTypedInputTests at 00ff77641) with its isolated id swapped for the shared valid
    // example, a lowercase UUID as production emits: the claim frame is its pinned serialization, the other is the same
    // sorted-key encoding without the field.
    const sharedSwiftId = '71fd9b5b-bcd2-4507-8cb9-55515eb30d5c';
    const iphoneFrame = (id: string, claim: boolean) => (claim
      ? '{"clientMessageId":"ID","microphoneSuspended":true,"text":"Hello","type":"jarvis.voice.input_text"}'
      : '{"clientMessageId":"ID","text":"Hello","type":"jarvis.voice.input_text"}').replace('ID', id);
    const sendRaw = async (relay: Relay, frame: string) => {
      const before = receipts(relay).length;
      relay.browser.send(frame);
      await until(() => receipts(relay).length > before, 'typed receipt');
      return receipts(relay).at(-1);
    };

    it('interoperates with the iPhone client\'s exact frames: the capability it reads, the claim it sends, the receipts it decodes and the older frame without a claim', async () => {
      const relay = await start('iphone_wire');
      // The client decodes the capability only from exactly true and needs a positive maxChars.
      expect(relay.received.find(e => e.type === 'jarvis.voice.input_text.ready')).toMatchObject({
        maxChars: 4000, acceptsMicrophoneSuspended: true,
      });
      micOn(relay);
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_wire' });
      await settle(liveSockets);
      audioFrame(relay);
      await settle(liveSockets);

      const id = sharedSwiftId;
      // An older client, or one that read no capability, sends no claim: the refusal is the one it already decodes, and
      // it consumes nothing, so the same id is free for the retry.
      expect(await sendRaw(relay, iphoneFrame(id, false))).toEqual({
        type: 'jarvis.voice.input_text.receipt', clientMessageId: id, status: 'rejected', reason: 'busy',
      });
      expect(typedItems(relay)).toEqual([]);

      audioFrame(relay);
      const accepted = await sendRaw(relay, iphoneFrame(id, true));
      expect(accepted).toEqual({
        type: 'jarvis.voice.input_text.receipt', clientMessageId: id, status: 'accepted', messageId: expect.stringMatching(/\S/u),
      });
      // A retry that lost the claim returns the same receipt and makes no second turn.
      expect(await sendRaw(relay, iphoneFrame(id, false))).toEqual(accepted);
      expect(typedItems(relay)).toHaveLength(1);
      expect(responseCreates(relay)).toHaveLength(1);
      expect(upstreamCancels(relay)).toEqual([]);
      expect(relay.browser.readyState).toBe(WebSocket.OPEN);
    });

    it('keeps the iPhone client\'s older frame working on a muted mic, so an older build is unchanged', async () => {
      const relay = await start('iphone_wire_old');
      micOn(relay);
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.muted' }));
      await settle(liveSockets);
      const id = sharedSwiftId;
      expect(await sendRaw(relay, iphoneFrame(id, false))).toMatchObject({ clientMessageId: id, status: 'accepted' });
      expect(typedItems(relay)).toHaveLength(1);
    });

    // The Swift test's own isolated id ("id-1") is not a UUID and never leaves a real client: it stays an invalid frame.
    it.each([true, false])('keeps the Swift fixture\'s isolated id "id-1" an invalid frame, with the claim %s', async claim => {
      const relay = await start(`iphone_wire_invalid_${claim}`);
      micOn(relay);
      const closed = new Promise<number>(resolve => relay.browser.once('close', code => resolve(code)));
      relay.browser.send(iphoneFrame('id-1', claim));
      expect(await closed).toBe(1008);
      expect(receipts(relay)).toEqual([]);
      expect(typedItems(relay)).toEqual([]);
    });

    it('keeps a committed spoken turn owed its reply out of reach of the claim, until the provider has been quiet for a whole reply wait', async () => {
      const logs: string[] = [];
      const relay = await start('owed', { logs });
      micOn(relay);
      await speakTurn(relay, 'item_owed', 'Spoken words');
      audioFrame(relay);
      await settle(liveSockets);
      expect(await sendWith(relay, 'Count to 10', suspended)).toMatchObject({ status: 'rejected', reason: 'busy' });
      expect(typedItems(relay)).toEqual([]);
      expect(upstreamCancels(relay)).toEqual([]);
      expect(busyReasons(logs)).toEqual(['unanswered_turn']);
      await idleFor(10_100);
      expect(await sendWith(relay, 'Count to 10', suspended)).toMatchObject({ status: 'accepted' });
      expect(logs.join('')).not.toContain('releasedSuspendedSpeech');
    });

    it.skipIf(interruptResponse)('never lets the claim cancel or replace a tool or PI run that is still working, and leaves it to finish', async () => {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const piInputs: ConversationAgentInput[] = [];
      const logs: string[] = [];
      const relay = await start('paused_tool', {
        logs,
        pi: { async *stream(input) { piInputs.push(input); await gate; yield 'Done.'; } },
      });
      micOn(relay);
      await speakTurn(relay, 'item_slow', 'Do something slow');
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_slow' } });
      relay.sendUpstream(completedToolResponse('call_slow', VOICE_TOOL_ASK_JARVIS, { request: 'x' }, 'resp_slow'));
      await until(() => piInputs.length === 1, 'PI run started');
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_maps' });
      await settle(liveSockets);
      audioFrame(relay);
      await settle(liveSockets);
      expect(await sendWith(relay, 'Never mind', suspended)).toMatchObject({ status: 'rejected', reason: 'busy' });
      expect(busyReasons(logs)).toEqual(['assistant_work']);
      expect(typedItems(relay)).toEqual([]);
      expect(upstreamCancels(relay)).toEqual([]);
      release();
      await settle(liveSockets);
      expect(piInputs.map(input => input.text)).toEqual(['Do something slow']);
      expect(relay.browser.readyState).toBe(WebSocket.OPEN);
    });

    it('leaves a manual mute alone, and a reconnect carries no claim into the new call', async () => {
      const relay = await start('paused_mute');
      micOn(relay);
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_muted' });
      await settle(liveSockets);
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.muted' }));
      await settle(liveSockets);
      expect(await sendWith(relay, 'Count to 10', suspended)).toMatchObject({ status: 'accepted' });
      // The claim is not an unmute: the muted mic still may not stream.
      const closed = new Promise<number>(resolve => relay.browser.once('close', code => resolve(code)));
      audioFrame(relay);
      expect(await closed).toBe(1008);

      const again = await start('paused_reconnect');
      micOn(again);
      again.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_again' });
      await settle(liveSockets);
      audioFrame(again);
      await settle(liveSockets);
      expect(await send(again, 'Count to 10')).toMatchObject({ status: 'rejected', reason: 'busy' });
      expect(await sendWith(again, 'Count to 10', suspended)).toMatchObject({ status: 'accepted' });
    });

    it('does not lose a long utterance: typed text waits for it, and its late commit and final are answered as usual', async () => {
      const piInputs: ConversationAgentInput[] = [];
      const relay = await start('long', { pi: { async *stream(input) { piInputs.push(input); yield 'Done.'; } } });
      micOn(relay);
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_long' });
      await settle(liveSockets);
      await streamFor(relay, 25_000);
      expect(await send(relay, 'Count to 10')).toMatchObject({ status: 'rejected', reason: 'busy' });

      relay.sendUpstream({ type: 'input_audio_buffer.speech_stopped', item_id: 'item_long' });
      await relay.commitTurn('item_long');
      await idleFor(12_000);
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'A long request' });
      await asked(relay, 'long');
      expect(piInputs.map(input => input.text)).toEqual(['A long request']);
      expect(typedItems(relay)).toEqual([]);
    });

    it('takes typed text at once when a start that was never real is stopped or muted, and still answers speech that commits after it', async () => {
      const logs: string[] = [];
      const stopped = await start('phantom_stop', { logs });
      micOn(stopped);
      stopped.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_noise' });
      await settle(liveSockets);
      expect(await send(stopped, 'Count to 10')).toMatchObject({ status: 'rejected', reason: 'busy' });
      stopped.sendUpstream({ type: 'input_audio_buffer.speech_stopped', item_id: 'item_noise' });
      await settle(liveSockets);
      expect(await send(stopped, 'Count to 10')).toMatchObject({ status: 'accepted' });

      const muted = await start('phantom_mute', { logs });
      micOn(muted);
      muted.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_noise' });
      await settle(liveSockets);
      expect(await send(muted, 'Count to 10')).toMatchObject({ status: 'rejected', reason: 'busy' });
      muted.browser.send(JSON.stringify({ type: 'jarvis.microphone.muted' }));
      await settle(liveSockets);
      expect(await send(muted, 'Count to 10')).toMatchObject({ status: 'accepted' });
      expect(busyReasons(logs)).toEqual(['mic_input', 'mic_input']);
    });

    it('takes typed text after transcription alone left an uncommitted turn behind, without waiting for a timer', async () => {
      const logs: string[] = [];
      const relay = await start('mai', { logs });
      micOn(relay);
      audioFrame(relay);
      await until(() => relay.maiEvents.some(e => e.type === 'input_audio_buffer.append'), 'MAI audio append');
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.delta', delta: 'background chatter' });
      await settle(liveSockets);
      expect(await send(relay, 'Count to 10')).toMatchObject({ status: 'accepted' });
      expect(typedItems(relay)).toHaveLength(1);
      expect(busyReasons(logs)).toEqual([]);
    });

    it('takes typed text at once after a committed turn the transcriber heard no words in, and keeps one for a turn with words', async () => {
      const relay = await start('noise');
      micOn(relay);
      await speakTurn(relay, 'item_noise', '');
      await settle(liveSockets);
      expect(await send(relay, 'Count to 10')).toMatchObject({ status: 'accepted' });

      const heard = await start('heard');
      micOn(heard);
      await speakTurn(heard, 'item_heard', 'Something real');
      await settle(liveSockets);
      expect(await send(heard, 'Count to 10')).toMatchObject({ status: 'rejected', reason: 'busy' });
      expect(typedItems(heard)).toEqual([]);
    });

    it('releases a spoken turn only after the provider itself has been quiet for a whole reply wait, and any provider event restarts it', async () => {
      const logs: string[] = [];
      const relay = await start('quiet', { logs });
      micOn(relay);
      await speakTurn(relay, 'item_wait', 'Waiting for an answer');
      await idleFor(9_900);
      expect(await send(relay, 'Count to 10')).toMatchObject({ status: 'rejected', reason: 'busy' });
      relay.sendUpstream({ type: 'rate_limits.updated', rate_limits: [] });
      await settle(liveSockets);
      await idleFor(9_900);
      expect(await send(relay, 'Count to 10')).toMatchObject({ status: 'rejected', reason: 'busy' });
      expect(typedItems(relay)).toEqual([]);
      await idleFor(200);
      expect(await send(relay, 'Count to 10')).toMatchObject({ status: 'accepted' });
      expect(busyReasons(logs)).toEqual(['unanswered_turn', 'unanswered_turn']);
    });

    it('never ages out a turn a response, a tool or a long PI run is still working on', async () => {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const piInputs: ConversationAgentInput[] = [];
      const logs: string[] = [];
      const relay = await start('slow_pi', {
        logs,
        pi: { async *stream(input) { piInputs.push(input); await gate; yield 'Done.'; } },
      });
      micOn(relay);
      await speakTurn(relay, 'item_slow', 'Do something slow');
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_slow' } });
      relay.sendUpstream(completedToolResponse('call_slow', VOICE_TOOL_ASK_JARVIS, { request: 'x' }, 'resp_slow'));
      await until(() => piInputs.length === 1, 'PI run started');
      await idleFor(45_000);
      if (interruptResponse) {
        // Interruption is allowed: typed text takes over the slow run at once, and no spoken turn is left behind.
        expect(await send(relay, 'Never mind')).toMatchObject({ status: 'accepted' });
        release();
      } else {
        expect(await send(relay, 'Never mind')).toMatchObject({ status: 'rejected', reason: 'busy' });
        expect(busyReasons(logs)).toEqual(['assistant_work']);
        expect(typedItems(relay)).toEqual([]);
        release();
      }
      await settle(liveSockets);
      expect(piInputs.map(input => input.text)).toEqual(['Do something slow']);
    });

    it('tells a status announcement nothing about stale spoken state, and the same state never blocks one', async () => {
      const relay = await start('status');
      micOn(relay);
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_noise' });
      relay.sendUpstream({ type: 'input_audio_buffer.speech_stopped', item_id: 'item_noise' });
      await settle(liveSockets);
      await relay.commitTurn('item_noise');
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: '' });
      await settle(liveSockets);
      relay.app.nowEventHub.publish({ type: 'status', kind: 'deployment_failed' });
      await new Promise(resolve => setTimeout(resolve, 600));
      await until(() => responseCreates(relay).length === 1, 'status announcement create sent');
      // An announcement in flight is assistant work like any other: typed text takes it over only when interruption is on.
      if (interruptResponse) {
        expect(await send(relay, 'Count to 10')).toMatchObject({ status: 'accepted' });
        expect(typedItems(relay)).toHaveLength(1);
      } else {
        expect(await send(relay, 'Count to 10')).toMatchObject({ status: 'rejected', reason: 'busy' });
        expect(typedItems(relay)).toEqual([]);
      }
    });

    it('drops a spoken turn nobody answered, so the typed turn and the next spoken turn each get their own answer', async () => {
      const piInputs: ConversationAgentInput[] = [];
      const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
      const relay = await start('unanswered', {
        writes,
        pi: { async *stream(input) { piInputs.push(input); yield 'Done.'; } },
      });
      micOn(relay);
      await speakTurn(relay, 'item_old', 'Old unanswered words');
      expect(await send(relay, 'Count to 10')).toMatchObject({ status: 'rejected', reason: 'busy' });
      expect(typedItems(relay)).toEqual([]);

      await idleFor(10_100);
      expect(await send(relay, 'Count to 10')).toMatchObject({ status: 'accepted' });
      expect(typedItems(relay)).toHaveLength(1);
      speakReply(relay, 'resp_typed', 'One, two, three.');
      await until(() => writes.some(w => w.role === 'jarvis' && w.text === 'One, two, three.'), 'typed reply saved');
      expect(piInputs).toEqual([]);

      await speakTurn(relay, 'item_new', 'Fresh spoken words');
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_new' } });
      relay.sendUpstream(completedToolResponse('call_new', VOICE_TOOL_ASK_JARVIS, { request: 'x' }, 'resp_new'));
      await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_new'), 'tool output');
      expect(piInputs.map(input => input.text)).toEqual(['Fresh spoken words']);
    });

    it.skipIf(!interruptResponse)('still answers speech that commits after typed text took over a reply, when its start had not become a turn yet', async () => {
      const piInputs: ConversationAgentInput[] = [];
      const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
      const relay = await start('restamp', {
        writes,
        pi: { async *stream(input) { piInputs.push(input); yield 'Done.'; } },
      });
      micOn(relay);
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_late' });
      relay.sendUpstream({ type: 'input_audio_buffer.speech_stopped', item_id: 'item_late' });
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_busy' } });
      relay.sendUpstream({
        type: 'response.output_audio.delta', response_id: 'resp_busy', delta: Buffer.alloc(64, 3).toString('base64'),
      });
      await settle(liveSockets);
      expect(await send(relay, 'Count to 10')).toMatchObject({ status: 'accepted' });
      relay.sendUpstream({ type: 'response.done', response: { id: 'resp_busy', status: 'cancelled' } });
      speakReply(relay, 'resp_typed', 'One, two, three.');
      await until(() => writes.some(w => w.role === 'jarvis' && w.text === 'One, two, three.'), 'typed reply saved');

      await relay.commitTurn('item_late');
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Real words' });
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_late' } });
      relay.sendUpstream(completedToolResponse('call_late', VOICE_TOOL_ASK_JARVIS, { request: 'x' }, 'resp_late'));
      await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_late'), 'tool output');
      expect(piInputs.map(input => input.text)).toEqual(['Real words']);
    });

    it('takes typed text right after a spoken turn was answered through a tool and a spoken reply', async () => {
      const piInputs: ConversationAgentInput[] = [];
      const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
      const relay = await start('answered', {
        writes,
        pi: { async *stream(input) { piInputs.push(input); yield 'One, two, three.'; } },
      });
      micOn(relay);
      await speakTurn(relay, 'item_count', 'Count to 10');
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_count' } });
      relay.sendUpstream(completedToolResponse('call_count', VOICE_TOOL_ASK_JARVIS, { request: 'x' }, 'resp_count'));
      await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_count'), 'tool output');
      speakReply(relay, 'resp_resume', 'One, two, three.');
      relay.sendUpstream({ type: 'input_audio_buffer.speech_stopped' });
      await until(() => writes.some(w => w.role === 'jarvis' && w.text === 'One, two, three.'), 'spoken reply saved');
      expect(piInputs.map(input => input.text)).toEqual(['Count to 10']);

      const createsBefore = responseCreates(relay).length;
      expect(await send(relay, 'Now count to 20')).toMatchObject({ status: 'accepted' });
      expect(typedItems(relay)).toHaveLength(1);
      expect(responseCreates(relay)).toHaveLength(createsBefore + 1);
    });
  });

  describe.each([
    { scope: 'windows', interruptResponse: true },
    { scope: 'windows', interruptResponse: false },
    { scope: 'iphone', interruptResponse: true },
    { scope: 'iphone', interruptResponse: false },
  ] as const)('a reply the provider finished while its audio is still playing (build 254, 18:16): $scope scope, interruptResponse $interruptResponse', ({ scope, interruptResponse }) => {
    type Relay = Awaited<ReturnType<typeof startRelay>>;
    type Writes = Array<{ id: string; role: string; text: string; model: string | null }>;
    const pcm = (seconds: number) => Buffer.alloc(seconds * 48_000, 3).toString('base64');
    const start = (id: string, options: { pi?: Parameters<typeof startRelay>[1]; logs?: string[]; writes?: Writes } = {}) =>
      startRelay(storeFor(`${scope}-tail-${id}`, options.writes), options.pi ?? { async *stream() { yield 'unused'; } }, options.logs, {
        headers: scope === 'windows' ? windowsHeaders : iphoneHeaders,
        interruptResponse,
      });
    const micOn = (relay: Relay) => relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    const idleFor = async (ms: number) => {
      clock.runTo(clock.now() + ms);
      await settle(liveSockets);
    };
    const records = (logs: string[], msg: string) => logs
      .flatMap(chunk => chunk.split('\n').filter(Boolean))
      .map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(record => record.msg === msg);
    const cancelledIds = (relay: Relay) =>
      relay.received.filter(e => e.type === 'jarvis.voice.response.cancelled').map(e => e.responseId);
    const completedIds = (relay: Relay) =>
      relay.received.filter(e => e.type === 'jarvis.voice.response.completed').map(e => e.responseId);
    const speechStarted = async (relay: Relay, itemId: string) => {
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: itemId });
      await settle(liveSockets);
    };
    // The provider generates audio faster than real time: the whole reply is sent and finished while the device plays it.
    const finishReply = async (relay: Relay, id: string, seconds: number, transcript = 'One, two, three, four, five.') => {
      const before = completedIds(relay).length;
      relay.sendUpstream({ type: 'response.created', response: { id } });
      relay.sendUpstream({ type: 'response.output_audio.delta', response_id: id, delta: pcm(seconds) });
      relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: id, transcript });
      relay.sendUpstream({ type: 'response.done', response: { id, status: 'completed' } });
      await until(() => completedIds(relay).length > before, `${id} completed`);
      return completedIds(relay).at(-1);
    };
    const countedTurn = async (relay: Relay, seconds = 5) => {
      micOn(relay);
      await speakTurn(relay, 'item_count', 'Count to 10');
      return finishReply(relay, 'resp_count', seconds);
    };

    it('cuts the playing audio when Dan speaks over it, once, and still answers what he said', async () => {
      const logs: string[] = [];
      const piInputs: ConversationAgentInput[] = [];
      const writes: Writes = [];
      const relay = await start('count', {
        logs, writes,
        pi: { async *stream(input) { piInputs.push(input); yield 'Okay.'; } },
      });
      micOn(relay);
      await speakTurn(relay, 'item_count', 'Count to 10');
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_count' } });
      relay.sendUpstream(completedToolResponse('call_count', VOICE_TOOL_ASK_JARVIS, { request: 'x' }, 'resp_count'));
      await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_count'), 'tool output');
      const replyId = await finishReply(relay, 'resp_resume', 5);
      expect(relay.upstreamEvents.some(e => e.type === 'response.cancel')).toBe(false);

      await idleFor(1_000);
      await speechStarted(relay, 'item_stop');
      expect(cancelledIds(relay)).toEqual(interruptResponse ? [replyId] : []);
      const interrupted = records(logs, 'voice.playback_interrupted');
      expect(interrupted).toHaveLength(interruptResponse ? 1 : 0);
      if (interruptResponse) {
        expect(interrupted[0]).toMatchObject({ reason: 'speech_started', queuedMs: 5_000 });
        expect(Number(interrupted[0]!.playedMs) + Number(interrupted[0]!.remainingMs)).toBe(5_000);
        expect(Number(interrupted[0]!.playedMs)).toBeGreaterThanOrEqual(1_000);
      }
      expect(records(logs, 'voice.activity_published')
        .some(record => record.state === 'interrupted' && record.reason === 'speech_started')).toBe(interruptResponse);

      // What he said while the reply was playing is a real turn and is answered once.
      relay.sendUpstream({ type: 'input_audio_buffer.speech_stopped' });
      await relay.commitTurn('item_stop');
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Okay, now count to 20' });
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_stop' } });
      relay.sendUpstream(completedToolResponse('call_stop', VOICE_TOOL_ASK_JARVIS, { request: 'x' }, 'resp_stop'));
      await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_stop'), 'second tool output');
      expect(piInputs.map(input => input.text)).toEqual(['Count to 10', 'Okay, now count to 20']);
      expect(cancelledIds(relay)).toEqual(interruptResponse ? [replyId] : []);
    });

    it('does not cut the same reply twice or accept its late audio afterwards', async () => {
      const logs: string[] = [];
      const relay = await start('late', { logs });
      await countedTurn(relay);
      await idleFor(500);
      await speechStarted(relay, 'item_b');
      const after = relay.received.length;
      relay.sendUpstream({ type: 'response.output_audio.delta', response_id: 'resp_count', delta: pcm(1) });
      relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: 'resp_count', transcript: 'Stale words' });
      await speechStarted(relay, 'item_c');
      expect(relay.received.slice(after)).toEqual([]);
      expect(cancelledIds(relay)).toHaveLength(interruptResponse ? 1 : 0);
      expect(records(logs, 'voice.playback_interrupted')).toHaveLength(interruptResponse ? 1 : 0);
    });

    it('leaves a reply alone once its audio has had time to finish playing', async () => {
      const logs: string[] = [];
      const relay = await start('over', { logs });
      await countedTurn(relay);
      await idleFor(5_000 + 1_500 + 100);
      await speechStarted(relay, 'item_late');
      expect(cancelledIds(relay)).toEqual([]);
      expect(records(logs, 'voice.playback_interrupted')).toEqual([]);
    });

    it('leaves a reply alone once the device reported that it finished playing', async () => {
      const logs: string[] = [];
      const relay = await start('receipt', { logs });
      const replyId = await countedTurn(relay);
      await idleFor(500);
      relay.browser.send(JSON.stringify({ type: 'jarvis.voice.playback.completed', responseId: replyId, audible: true }));
      await settle(liveSockets);
      await speechStarted(relay, 'item_after');
      expect(cancelledIds(relay)).toEqual([]);
      expect(records(logs, 'voice.playback_receipt')).toHaveLength(1);
      expect(records(logs, 'voice.playback_receipt')[0]).toMatchObject({ audible: true, queuedMs: 5_000 });
    });

    it('still cuts the playing audio when the device reports a different reply as finished', async () => {
      const relay = await start('other');
      const replyId = await countedTurn(relay);
      await idleFor(500);
      relay.browser.send(JSON.stringify({ type: 'jarvis.voice.playback.completed', responseId: 'voice_other', audible: false }));
      await settle(liveSockets);
      await speechStarted(relay, 'item_after');
      expect(cancelledIds(relay)).toEqual(interruptResponse ? [replyId] : []);
    });

    it('cuts the playing reply but never a newer one with nothing playing, even though Windows matches only its newest reply', async () => {
      const logs: string[] = [];
      const relay = await start('newest', { logs });
      const replyId = await countedTurn(relay);
      // A later reply with no audio of its own (a short status line) is the newest one on the client.
      const noteId = await (async () => {
        const before = completedIds(relay).length;
        relay.sendUpstream({ type: 'response.created', response: { id: 'resp_note' } });
        relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: 'resp_note', transcript: 'Noted.' });
        relay.sendUpstream({ type: 'response.done', response: { id: 'resp_note', status: 'completed' } });
        await until(() => completedIds(relay).length > before, 'note completed');
        return completedIds(relay).at(-1);
      })();
      expect(noteId).not.toBe(replyId);
      await idleFor(500);
      await speechStarted(relay, 'item_stop');
      expect(cancelledIds(relay)).toEqual(interruptResponse ? [replyId] : []);
      if (interruptResponse) expect(records(logs, 'voice.playback_interrupted')[0]).toMatchObject({ queuedMs: 5_000, replies: 1 });
      await speechStarted(relay, 'item_again');
      expect(cancelledIds(relay)).not.toContain(noteId);
    });

    it('cancels every reply that still has audio queued, not only the newest, and counts them in one aggregate', async () => {
      const logs: string[] = [];
      const relay = await start('queue', { logs });
      const firstId = await countedTurn(relay, 5);
      const secondId = await finishReply(relay, 'resp_second', 3, 'Six, seven, eight.');
      expect(secondId).not.toBe(firstId);
      await idleFor(500);
      await speechStarted(relay, 'item_stop');
      expect(cancelledIds(relay)).toEqual(interruptResponse ? [firstId, secondId] : []);
      const interrupted = records(logs, 'voice.playback_interrupted');
      expect(interrupted).toHaveLength(interruptResponse ? 1 : 0);
      if (interruptResponse) {
        expect(interrupted[0]).toMatchObject({ reason: 'speech_started', queuedMs: 8_000, replies: 2 });
        expect(Number(interrupted[0]!.playedMs) + Number(interrupted[0]!.remainingMs)).toBe(8_000);
        expect(Number(interrupted[0]!.playedMs)).toBe(500);
      }
      await speechStarted(relay, 'item_again');
      expect(cancelledIds(relay)).toHaveLength(interruptResponse ? 2 : 0);
    });

    it('cancels the reply being generated and the finished one still queued before it, each once', async () => {
      const logs: string[] = [];
      const relay = await start('active', { logs });
      const queuedId = await countedTurn(relay, 5);
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_long' } });
      relay.sendUpstream({ type: 'response.output_audio.delta', response_id: 'resp_long', delta: pcm(2) });
      await until(() => relay.received.some(e => e.type === 'jarvis.voice.response.started' && e.responseId !== queuedId), 'second reply started');
      const activeId = relay.received.filter(e => e.type === 'jarvis.voice.response.started').at(-1)!.responseId;
      await idleFor(500);
      await speechStarted(relay, 'item_stop');
      expect(cancelledIds(relay)).toEqual(interruptResponse ? [activeId, queuedId] : []);
      expect(relay.upstreamEvents.filter(e => e.type === 'response.cancel')).toHaveLength(interruptResponse ? 1 : 0);
      if (interruptResponse) expect(records(logs, 'voice.playback_interrupted')[0]).toMatchObject({ queuedMs: 5_000, replies: 1 });
    });

    it('cuts a finished reply and one that already started after it, once each, when Dan speaks over both', async () => {
      const relay = await start('both');
      const queuedId = await countedTurn(relay, 5);
      const startedId = await finishReply(relay, 'resp_b', 3, 'Six, seven, eight.');
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_c' } });
      relay.sendUpstream({ type: 'response.output_audio.delta', response_id: 'resp_c', delta: pcm(2) });
      await until(() => relay.received.filter(e => e.type === 'jarvis.voice.response.started').length === 3, 'third reply started');
      const activeId = relay.received.filter(e => e.type === 'jarvis.voice.response.started').at(-1)!.responseId;
      await idleFor(500);
      await speechStarted(relay, 'item_stop');
      expect(new Set(cancelledIds(relay))).toEqual(new Set(interruptResponse ? [queuedId, startedId, activeId] : []));
      expect(cancelledIds(relay)).toHaveLength(interruptResponse ? 3 : 0);
      await speechStarted(relay, 'item_again');
      expect(cancelledIds(relay)).toHaveLength(interruptResponse ? 3 : 0);
    });

    it('does not cancel a reply that already started because an earlier reply ended on its own', async () => {
      const relay = await start('stale-a');
      const firstId = await countedTurn(relay, 5);
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_b' } });
      relay.sendUpstream({ type: 'response.output_audio.delta', response_id: 'resp_b', delta: pcm(2) });
      await until(() => relay.received.some(e => e.type === 'jarvis.voice.response.started' && e.responseId !== firstId), 'second reply started');
      const secondId = relay.received.filter(e => e.type === 'jarvis.voice.response.started').at(-1)!.responseId;

      // The provider reports the first reply as cancelled after the second one began. Nobody spoke, so nothing is cut.
      const after = relay.received.length;
      relay.sendUpstream({ type: 'response.cancelled', response: { id: 'resp_count' } });
      relay.sendUpstream({ type: 'response.done', response: { id: 'resp_count', status: 'cancelled' } });
      relay.sendUpstream({ type: 'response.output_audio.delta', response_id: 'resp_b', delta: pcm(1) });
      await until(() => relay.received.slice(after).some(e => e.type === 'jarvis.voice.audio.delta' && e.responseId === secondId), 'second reply audio');
      expect(relay.received.slice(after).filter(e => e.type === 'jarvis.voice.response.cancelled')).toEqual([]);
      expect(relay.upstreamEvents.some(e => e.type === 'response.cancel')).toBe(false);

      // Dan speaking afterwards is the real interruption, and it still reaches both replies.
      await idleFor(500);
      await speechStarted(relay, 'item_stop');
      expect(new Set(cancelledIds(relay))).toEqual(new Set(interruptResponse ? [firstId, secondId] : []));
      expect(cancelledIds(relay)).toHaveLength(interruptResponse ? 2 : 0);
    });

    it('keeps an earlier reply owed a cut when only the newer one is cancelled by the provider', async () => {
      const relay = await start('stale-b');
      const firstId = await countedTurn(relay, 5);
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_b' } });
      relay.sendUpstream({ type: 'response.output_audio.delta', response_id: 'resp_b', delta: pcm(2) });
      await until(() => relay.received.some(e => e.type === 'jarvis.voice.response.started' && e.responseId !== firstId), 'second reply started');
      const secondId = relay.received.filter(e => e.type === 'jarvis.voice.response.started').at(-1)!.responseId;
      relay.sendUpstream({ type: 'response.cancelled', response: { id: 'resp_b' } });
      await until(() => cancelledIds(relay).includes(secondId), 'second reply cancelled');
      expect(cancelledIds(relay)).toEqual([secondId]);

      // A cancel names one reply: the first reply's audio is still queued, so Dan's interruption still reaches it.
      await idleFor(500);
      await speechStarted(relay, 'item_stop');
      expect(cancelledIds(relay)).toEqual(interruptResponse ? [secondId, firstId] : [secondId]);
      await speechStarted(relay, 'item_again');
      expect(cancelledIds(relay)).toHaveLength(interruptResponse ? 2 : 1);
    });

    it('never cancels a newer reply for an earlier cut, even when a delayed receipt for the cut reply arrives', async () => {
      const relay = await start('delayed');
      const firstId = await countedTurn(relay, 5);
      await idleFor(500);
      await speechStarted(relay, 'item_stop');
      expect(cancelledIds(relay)).toEqual(interruptResponse ? [firstId] : []);

      // What he said is answered with a new reply that queues its own audio.
      relay.sendUpstream({ type: 'input_audio_buffer.speech_stopped' });
      await relay.commitTurn('item_stop');
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Okay, now stop' });
      const secondId = await finishReply(relay, 'resp_second', 3, 'Stopped.');
      expect(secondId).not.toBe(firstId);

      // The device only now reports the reply it had flushed. That is not a receipt for the new reply.
      relay.browser.send(JSON.stringify({ type: 'jarvis.voice.playback.completed', responseId: firstId, audible: false }));
      await settle(liveSockets);
      expect(cancelledIds(relay)).toEqual(interruptResponse ? [firstId] : []);

      await idleFor(500);
      await speechStarted(relay, 'item_again');
      expect(cancelledIds(relay)).toEqual(interruptResponse ? [firstId, secondId] : []);
    });

    it('lets a receipt clear that reply and the ones queued before it, but never one queued after it', async () => {
      const logs: string[] = [];
      const relay = await start('receipts', { logs });
      const firstId = await countedTurn(relay, 5);
      const secondId = await finishReply(relay, 'resp_second', 3, 'Six, seven, eight.');
      await idleFor(500);
      relay.browser.send(JSON.stringify({ type: 'jarvis.voice.playback.completed', responseId: firstId, audible: true }));
      await settle(liveSockets);
      expect(records(logs, 'voice.playback_receipt')).toHaveLength(1);
      expect(records(logs, 'voice.playback_receipt')[0]).toMatchObject({ audible: true, queuedMs: 5_000 });
      await speechStarted(relay, 'item_stop');
      expect(cancelledIds(relay)).toEqual(interruptResponse ? [secondId] : []);

      const logsBoth: string[] = [];
      const both = await start('receipts-both', { logs: logsBoth });
      await countedTurn(both, 5);
      const newestId = await finishReply(both, 'resp_second', 3, 'Six, seven, eight.');
      await idleFor(500);
      both.browser.send(JSON.stringify({ type: 'jarvis.voice.playback.completed', responseId: newestId, audible: true }));
      await settle(liveSockets);
      await speechStarted(both, 'item_stop');
      expect(cancelledIds(both)).toEqual([]);
      expect(records(logsBoth, 'voice.playback_receipt')[0]).toMatchObject({ queuedMs: 3_000 });
    });

    it('does not cancel a reply whose audio has certainly played out when a newer one is queued', async () => {
      const relay = await start('expired');
      await countedTurn(relay, 5);
      await idleFor(5_000 + 1_500 + 500);
      const secondId = await finishReply(relay, 'resp_second', 3, 'Six, seven, eight.');
      await idleFor(500);
      await speechStarted(relay, 'item_stop');
      expect(cancelledIds(relay)).toEqual(interruptResponse ? [secondId] : []);
    });

    it('lets typed Send cancel every queued reply too', async () => {
      const relay = await start('typed-queue');
      const firstId = await countedTurn(relay, 5);
      const secondId = await finishReply(relay, 'resp_second', 3, 'Six, seven, eight.');
      await idleFor(500);
      const before = receipts(relay).length;
      sendTyped(relay, inputTextId(), 'Stop counting');
      await until(() => receipts(relay).length > before, 'typed receipt');
      expect(receipts(relay).at(-1)).toMatchObject({ status: 'accepted' });
      expect(cancelledIds(relay)).toEqual(interruptResponse ? [firstId, secondId] : []);
    });

    it('keeps the single upstream cancel for a reply that is still being generated', async () => {
      const logs: string[] = [];
      const relay = await start('live', { logs });
      micOn(relay);
      await speakTurn(relay, 'item_count', 'Count to 20');
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_long' } });
      relay.sendUpstream({ type: 'response.output_audio.delta', response_id: 'resp_long', delta: pcm(2) });
      await until(() => relay.received.some(e => e.type === 'jarvis.voice.response.started'), 'reply started');
      const replyId = relay.received.find(e => e.type === 'jarvis.voice.response.started')!.responseId;
      await speechStarted(relay, 'item_stop');
      expect(cancelledIds(relay)).toEqual(interruptResponse ? [replyId] : []);
      expect(relay.upstreamEvents.filter(e => e.type === 'response.cancel')).toHaveLength(interruptResponse ? 1 : 0);
      expect(records(logs, 'voice.playback_interrupted')).toEqual([]);
    });

    it('lets typed Send cut the playing reply like speech does, then refuses a second send until it is answered', async () => {
      const logs: string[] = [];
      const relay = await start('typed', { logs });
      const replyId = await countedTurn(relay);
      await idleFor(1_000);
      const send = async (text: string) => {
        const before = receipts(relay).length;
        sendTyped(relay, inputTextId(), text);
        await until(() => receipts(relay).length > before, 'typed receipt');
        return receipts(relay).at(-1);
      };
      expect(await send('Now count to 20')).toMatchObject({ status: 'accepted' });
      expect(cancelledIds(relay)).toEqual(interruptResponse ? [replyId] : []);
      expect(typedItems(relay)).toHaveLength(1);
      expect(responseCreates(relay)).toHaveLength(1);
      const interrupted = records(logs, 'voice.playback_interrupted');
      expect(interrupted.map(record => record.reason)).toEqual(interruptResponse ? ['typed_input'] : []);

      expect(await send('Now count to 20')).toMatchObject({ status: 'rejected', reason: 'busy' });
      expect(typedItems(relay)).toHaveLength(1);
      expect(responseCreates(relay)).toHaveLength(1);
      expect(cancelledIds(relay)).toHaveLength(interruptResponse ? 1 : 0);
    });
  });

  describe('first-frame binding and mail selection', () => {
    const connectDesktop = (relay: Awaited<ReturnType<typeof startRelay>>) => {
      const lease = crypto.randomUUID();
      const connection = relay.broker.connect(relay.owner, () => true, false, lease);
      relay.broker.updateSnapshot(relay.owner, connection.sessionId, {
        device: { kind: 'desktop' }, windows: [], contextPanelOpen: true,
      }, lease);
      return { sessionId: connection.sessionId, surface: 'desktop' };
    };
    const mailSelection = { accountId: 'account', threadId: 'thread', messageId: 'syntheticPrivateMailId', revision: 'v1' };
    const sendBound = (
      relay: Awaited<ReturnType<typeof startRelay>>, windowsOrigin: unknown, text: string, extra: Record<string, unknown> = {},
    ) => {
      const id = inputTextId();
      relay.browser.send(JSON.stringify({
        type: 'jarvis.voice.input_text', clientMessageId: id, text, windowsOrigin, ...extra,
      }));
      return id;
    };

    it('pins mail from the muted-first typed frame to the typed turn, then lets the first audio negotiate without a second binding', async () => {
      const bound: Array<WindowsTurnOrigin | undefined> = [];
      const logs: string[] = [];
      const relay = await startRelay(storeFor('754'), {
        async *stream(input) { bound.push(windowsOriginForMessage(relay.owner, input.messageId)); yield 'Done.'; },
      }, logs, { headers: windowsHeaders });
      relay.app.mailService = { google: {} as never };
      const windowsOrigin = connectDesktop(relay);
      const id = sendBound(relay, windowsOrigin, 'Summarise this mail', { mailSelection });
      await until(() => receipts(relay).some(r => r.clientMessageId === id), 'receipt');
      expect(receipts(relay)[0]).toMatchObject({ status: 'accepted' });
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_mail' } });
      relay.sendUpstream(completedToolResponse('call_mail', VOICE_TOOL_ASK_JARVIS, { request: 'x' }, 'resp_mail'));
      await until(() => bound.length === 1, 'typed mail turn');
      expect(bound[0]?.mail?.selection).toEqual(mailSelection);
      expect(bound[0]?.mail?.active()).toBe(true);

      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      relay.browser.send(JSON.stringify({ type: 'jarvis.voice.input_audio.append', audio: 'AAE=', timingVersion: 1 }));
      await until(() => relay.upstreamEvents.some(e => e.type === 'input_audio_buffer.append'), 'first audio');
      expect(JSON.stringify(relay.upstreamEvents)).not.toContain('timingVersion');
      expect(JSON.stringify([logs, relay.upstreamEvents, relay.maiEvents])).not.toContain(mailSelection.messageId);
    });

    it('revokes the typed-first tab grant when the next context update drops it, before any later dispatch', async () => {
      const relay = await startRelay(storeFor('792'), { async *stream() { yield 'unused'; } }, undefined, { headers: windowsHeaders });
      const lease = crypto.randomUUID();
      const tabId = 'web-' + crypto.randomUUID();
      const grant = crypto.randomUUID();
      const connection = relay.broker.connect(relay.owner, () => true, false, lease);
      relay.broker.updateSnapshot(relay.owner, connection.sessionId, {
        device: { kind: 'desktop' }, windows: [{ viewId: tabId, title: 'Start' }], contextPanelOpen: false,
      }, lease);
      relay.broker.windowsBrowser.connect(relay.owner, connection.sessionId, () => true);
      const id = sendBound(relay, { sessionId: connection.sessionId, surface: 'browser', tabId }, 'What is on this page?', {
        windowsTabGrant: grant,
      });
      await until(() => receipts(relay).some(r => r.clientMessageId === id), 'receipt');
      expect(receipts(relay)[0]).toMatchObject({ status: 'accepted' });
      expect(relay.broker.windowsBrowser.isRevoked(grant)).toBe(false);
      relay.browser.send(JSON.stringify({
        type: 'jarvis.voice.windows.context', revision: 1, windowsOrigin: { sessionId: connection.sessionId, surface: 'desktop' },
      }));
      await until(() => relay.received.some(e => e.type === 'jarvis.voice.windows.context.result' && e.revision === 1), 'ack');
      expect(relay.broker.windowsBrowser.isRevoked(grant)).toBe(true);
      expect(JSON.stringify(relay.upstreamEvents)).not.toContain(grant);
    });

    it('after a rejected first typed binding, the first audio still binds the origin and selection once', async () => {
      const bound: Array<WindowsTurnOrigin | undefined> = [];
      const relay = await startRelay(storeFor('793'), {
        async *stream(input) { bound.push(windowsOriginForMessage(relay.owner, input.messageId)); yield 'Done.'; },
      }, undefined, { headers: windowsHeaders, interruptResponse: false });
      relay.app.mailService = { google: {} as never };
      const windowsOrigin = connectDesktop(relay);
      sendTyped(relay, inputTextId(), 'First, unbound');
      await until(() => receipts(relay).length === 1, 'first receipt');
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_open' } });
      const rejectedId = sendBound(relay, windowsOrigin, 'Too early', { mailSelection });
      await until(() => receipts(relay).length === 2, 'busy receipt');
      expect(receipts(relay)[1]).toMatchObject({ clientMessageId: rejectedId, status: 'rejected', reason: 'busy' });
      relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: 'resp_open', transcript: 'Ok.' });
      relay.sendUpstream({ type: 'response.done', response: { id: 'resp_open', status: 'completed' } });
      await settle(liveSockets);

      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      relay.browser.send(JSON.stringify({
        type: 'jarvis.voice.input_audio.append', audio: 'AAE=', windowsOrigin, mailSelection, timingVersion: 1,
      }));
      await until(() => relay.upstreamEvents.some(e => e.type === 'input_audio_buffer.append'), 'first audio');
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_bound' });
      await relay.commitTurn('item_bound');
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Summarise it' });
      relay.sendUpstream(completedToolResponse('call_bound', VOICE_TOOL_ASK_JARVIS, { request: 'x' }));
      await until(() => bound.length === 1, 'spoken PI turn');
      expect(bound[0]?.mail?.selection).toEqual(mailSelection);
      expect(typedItems(relay)).toHaveLength(1);
    });

    it('keeps the binding after a busy rejection and consumes it only on the accepted turn', async () => {
      const relay = await startRelay(storeFor('755'), { async *stream() { yield 'unused'; } }, undefined, {
        headers: windowsHeaders, interruptResponse: false,
      });
      relay.app.mailService = { google: {} as never };
      const windowsOrigin = connectDesktop(relay);
      sendTyped(relay, inputTextId(), 'First, unbound');
      await until(() => receipts(relay).length === 1, 'first receipt');
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_open' } });
      const updates = sessionUpdates(relay.upstreamEvents).length;

      const busyId = sendBound(relay, windowsOrigin, 'Too early', { mailSelection });
      await until(() => receipts(relay).length === 2, 'busy receipt');
      expect(receipts(relay)[1]).toMatchObject({ clientMessageId: busyId, status: 'rejected', reason: 'busy' });
      expect(sessionUpdates(relay.upstreamEvents)).toHaveLength(updates);
      expect(typedItems(relay)).toHaveLength(1);

      relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: 'resp_open', transcript: 'Ok.' });
      relay.sendUpstream({ type: 'response.done', response: { id: 'resp_open', status: 'completed' } });
      await settle(liveSockets);
      const retry = sendBound(relay, windowsOrigin, 'Now bound', { mailSelection });
      await until(() => receipts(relay).some(r => r.clientMessageId === retry), 'retry receipt');
      expect(receipts(relay).at(-1)).toMatchObject({ status: 'accepted' });
      expect(sessionUpdates(relay.upstreamEvents).length).toBeGreaterThan(updates);
    });

    it('refuses a typed turn whose mail selection changed before dispatch, before PI runs', async () => {
      const piInputs: ConversationAgentInput[] = [];
      const relay = await startRelay(storeFor('758'), {
        async *stream(input) { piInputs.push(input); yield 'Done.'; },
      }, undefined, { headers: windowsHeaders });
      relay.app.mailService = { google: {} as never };
      const windowsOrigin = connectDesktop(relay);
      const id = sendBound(relay, windowsOrigin, 'Reply to this mail', { mailSelection });
      await until(() => receipts(relay).some(r => r.clientMessageId === id), 'receipt');
      relay.browser.send(JSON.stringify({ type: 'jarvis.voice.windows.context', revision: 1, windowsOrigin, mailSelection: null }));
      await until(() => relay.received.some(e => e.type === 'jarvis.voice.windows.context.result' && e.applied), 'cleared');
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_stale' } });
      relay.sendUpstream(completedToolResponse('call_stale', VOICE_TOOL_ASK_JARVIS, { request: 'x' }, 'resp_stale'));
      await until(() => functionOutputs(relay.upstreamEvents).some(o => o.callId === 'call_stale'), 'tool output');
      expect(functionOutputs(relay.upstreamEvents).find(o => o.callId === 'call_stale')?.payload).toMatchObject({ status: 'refused' });
      expect(piInputs).toEqual([]);
    });

    it('closes when mail selection arrives after audio already bound the call, or a second binding follows a typed one', async () => {
      const audioFirst = await startRelay(storeFor('756'), { async *stream() { yield 'unused'; } }, undefined, {
        headers: windowsHeaders,
      });
      audioFirst.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      audioFirst.browser.send(JSON.stringify({ type: 'jarvis.voice.input_audio.append', audio: 'AAE=' }));
      await until(() => audioFirst.upstreamEvents.some(e => e.type === 'input_audio_buffer.append'), 'audio');
      const closedA = new Promise<number>(resolve => audioFirst.browser.once('close', code => resolve(code)));
      sendBound(audioFirst, connectDesktop(audioFirst), 'Late selection', { mailSelection });
      expect(await closedA).toBe(1008);
      expect(typedItems(audioFirst)).toEqual([]);

      const typedFirst = await startRelay(storeFor('757'), { async *stream() { yield 'unused'; } }, undefined, {
        headers: windowsHeaders,
      });
      typedFirst.app.mailService = { google: {} as never };
      const origin = connectDesktop(typedFirst);
      const id = sendBound(typedFirst, origin, 'Bound once', { mailSelection });
      await until(() => receipts(typedFirst).some(r => r.clientMessageId === id), 'receipt');
      const closedB = new Promise<number>(resolve => typedFirst.browser.once('close', code => resolve(code)));
      typedFirst.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      typedFirst.browser.send(JSON.stringify({
        type: 'jarvis.voice.input_audio.append', audio: 'AAE=', windowsOrigin: origin, mailSelection,
      }));
      expect(await closedB).toBe(1008);
      expect(typedFirst.upstreamEvents.some(e => e.type === 'input_audio_buffer.append')).toBe(false);
    });
  });

  // The press is stored through the shared receipt ledger (core/voice-press) before the model or any tool can act on it.
  describe('typed press storage shared across connections', () => {
    type Relay = Awaited<ReturnType<typeof startRelay>>;
    const idle: PiVoiceAgent = { async *stream() { yield 'unused'; } };
    const connect = (ledger: ReturnType<typeof pressLedger>, conversationId: string, logs?: string[]) =>
      startRelay(ledger.connect(conversationId), idle, logs, { headers: windowsHeaders });
    const rejected = (relay: Relay, reason: string) => receipts(relay).filter(r => r.status === 'rejected' && r.reason === reason);
    // A failed call is over once the server has dropped its connection. The browser sees the close first, so a test that
    // ends sooner makes app.close() drain the same connection and re-report its already handled storage failure.
    const callOver = (relay: Relay) => until(() => relay.app.shutdownConnections.size === 0, 'call over');

    it.each(['conflict', 'End'] as const)('bounds %s while a press is locked and never dispatches the late commit', async cause => {
      const ledger = pressLedger();
      let release!: () => void;
      ledger.state.gate = new Promise<void>(resolve => { release = resolve; });
      const relay = await connect(ledger, '9019');
      const id = inputTextId();
      sendTyped(relay, id, 'Save only this');
      await until(() => ledger.state.attempts === 1, 'press save started');
      const closed = new Promise<number>(resolve => relay.browser.once('close', code => resolve(code)));
      const closeCode = cause === 'conflict' ? 1008 : 1011;
      try {
        if (cause === 'conflict') sendTyped(relay, id, 'Conflicting wording');
        else relay.browser.send(JSON.stringify({ type: 'jarvis.session.end' }));
        await callOver(relay);
        expect(await closed).toBe(closeCode);
        expect(ledger.messages).toEqual([]);
      } finally { release(); }
      await until(() => ledger.state.recorded === 1, 'late press recorded as undispatched');
      expect(ledger.state).toMatchObject({ attempts: 1, marks: 1, answers: 0 });
      expect(ledger.messages.map(m => m.text)).toEqual(['Save only this']);
      expect(typedItems(relay)).toEqual([]);
      expect(receipts(relay)).toEqual([]);
      expect(relay.received.filter(e => e.type === 'jarvis.session.failed' || e.type === 'jarvis.session.ended'))
        .toEqual([{ type: 'jarvis.session.failed', closeCode, retryable: cause === 'End' }]);
    });

    it('stores the press first, then dispatches it once and pins the stop in view with the stored id', async () => {
      const ledger = pressLedger();
      let release!: () => void;
      ledger.state.gate = new Promise<void>(resolve => { release = resolve; });
      const relay = await connect(ledger, '9001');
      const noteRequest = vi.spyOn(relay.app.workContext, 'noteRequest');
      const id = inputTextId();
      sendTyped(relay, id, 'Add oat milk');
      sendTyped(relay, id, 'Add oat milk');
      await until(() => ledger.state.attempts === 1, 'press save started');
      await settle(liveSockets);
      expect(typedItems(relay)).toHaveLength(0);
      expect(responseCreates(relay)).toHaveLength(0);
      expect(noteRequest).not.toHaveBeenCalled();
      expect(receipts(relay)).toEqual([]);

      release();
      await until(() => receipts(relay).length === 1, 'accepted receipt');
      expect(receipts(relay)[0]).toEqual({ type: 'jarvis.voice.input_text.receipt', clientMessageId: id, status: 'accepted', messageId: '1' });
      expect(typedItems(relay)).toHaveLength(1);
      expect(responseCreates(relay)).toHaveLength(1);
      expect(noteRequest.mock.calls.map(call => call.slice(0, 2))).toEqual([[relay.owner, '1']]);
      expect(noteRequest.mock.results.map(result => result.value)).toEqual(['pinned']);

      sendTyped(relay, id, 'Add oat milk'); // a repeat of an accepted press is answered from memory: no second save, no second item
      await until(() => receipts(relay).length === 2, 'repeat receipt');
      expect(receipts(relay)[1]).toEqual(receipts(relay)[0]);
      expect(ledger.state.attempts).toBe(1);
      expect(typedItems(relay)).toHaveLength(1);
      expect(noteRequest).toHaveBeenCalledTimes(1);
      expect(ledger.messages.map(m => `${m.role}:${m.text}`)).toEqual(['dan:Add oat milk']);
    });

    it('answers a resend after a lost ack from the stored press and never sends or pins it again', async () => {
      const ledger = pressLedger();
      const relay = await connect(ledger, '9002');
      const noteRequest = vi.spyOn(relay.app.workContext, 'noteRequest');
      const id = inputTextId();
      ledger.state.fault = 'lose_ack';
      sendTyped(relay, id, 'Move the dentist');
      await until(() => receipts(relay).length === 1, 'unknown outcome receipt');
      expect(rejected(relay, 'unavailable')).toHaveLength(1);
      expect(ledger.messages).toHaveLength(1); // the row committed even though the ack never arrived
      expect(typedItems(relay)).toHaveLength(0);
      expect(noteRequest).not.toHaveBeenCalled();

      sendTyped(relay, id, 'Move the dentist');
      await until(() => receipts(relay).length === 2, 'saved receipt');
      expect(receipts(relay)[1]).toEqual({ type: 'jarvis.voice.input_text.receipt', clientMessageId: id, status: 'accepted', messageId: '1' });
      expect(ledger.state.attempts).toBe(2);
      expect(ledger.messages).toHaveLength(1);
      expect(typedItems(relay)).toHaveLength(0);
      expect(responseCreates(relay)).toHaveLength(0);
      expect(noteRequest).not.toHaveBeenCalled();
    });

    it('never sends one input upstream twice when a replaced connection resends it, and refuses other words under the same id', async () => {
      const ledger = pressLedger();
      const first = await connect(ledger, '9003');
      const id = inputTextId();
      sendTyped(first, id, 'Book a table for two');
      await until(() => receipts(first).length === 1, 'first receipt');
      expect(receipts(first)[0]).toMatchObject({ status: 'accepted', messageId: '1' });

      const second = await connect(ledger, '9003');
      sendTyped(second, id, 'Book a table for two');
      await until(() => receipts(second).length === 1, 'replacement receipt');
      expect(receipts(second)[0]).toEqual({ type: 'jarvis.voice.input_text.receipt', clientMessageId: id, status: 'accepted', messageId: '1' });

      const third = await connect(ledger, '9003');
      sendTyped(third, id, 'Book a table for four');
      await until(() => receipts(third).length === 1, 'conflict receipt');
      expect(rejected(third, 'conflict')).toHaveLength(1);

      expect([first, second, third].map(relay => typedItems(relay).length)).toEqual([1, 0, 0]);
      expect([first, second, third].map(relay => responseCreates(relay).length)).toEqual([1, 0, 0]);
      expect(ledger.messages.map(m => `${m.role}:${m.text}`)).toEqual(['dan:Book a table for two']);
    });

    it.each(['throw', 'unavailable'] as const)('keeps the draft and sends nothing when the store %s, with no automatic retry, and stores it once on a later resend', async (fault) => {
      const ledger = pressLedger();
      const logs: string[] = [];
      const relay = await connect(ledger, '9004', logs);
      const id = inputTextId();
      ledger.state.fault = fault;
      sendTyped(relay, id, 'Call the plumber');
      await until(() => receipts(relay).length === 1, 'rejected receipt');
      await settle(liveSockets);
      expect(rejected(relay, 'unavailable')).toHaveLength(1);
      expect(ledger.state.attempts).toBe(1);
      expect(ledger.messages).toEqual([]);
      expect(typedItems(relay)).toHaveLength(0);
      expect(relay.browser.readyState).toBe(WebSocket.OPEN);
      expect(logs.filter(line => line.includes('voice.typed_press_unsaved'))).toHaveLength(fault === 'throw' ? 1 : 0);
      expect(logs.join('')).not.toContain('database unreachable');

      sendTyped(relay, id, 'Call the plumber');
      await until(() => receipts(relay).length === 2, 'accepted receipt');
      expect(receipts(relay)[1]).toMatchObject({ status: 'accepted', messageId: '1' });
      expect(typedItems(relay)).toHaveLength(1);
      expect(ledger.messages).toHaveLength(1);
    });

    it('adopts an answer another adapter already stored for the press instead of writing a second one', async () => {
      const ledger = pressLedger();
      const relay = await connect(ledger, '9005');
      const id = inputTextId();
      sendTyped(relay, id, 'What is on today?');
      await until(() => receipts(relay).length === 1, 'accepted receipt');
      const other = await ledger.addTypedAnswer({
        owner: relay.owner, sessionId: '9005', requestMessageId: '1', text: 'Written by the other adapter', model: 'other',
      });
      expect(other.status).toBe('stored');

      speakReply(relay, 'resp_one', 'Your own reply.');
      await until(() => ledger.state.answers === 2, 'reply save attempted');
      await settle(liveSockets);
      expect(ledger.messages.map(m => `${m.role}:${m.text}`)).toEqual(['dan:What is on today?', 'jarvis:Written by the other adapter']);
      expect(relay.browser.readyState).toBe(WebSocket.OPEN);

      const later = await connect(ledger, '9005');
      sendTyped(later, id, 'What is on today?');
      await until(() => receipts(later).length === 1, 'saved receipt');
      expect(receipts(later)[0]).toMatchObject({ status: 'accepted', messageId: '1' });
      expect(typedItems(later)).toHaveLength(0);
      expect(ledger.messages).toHaveLength(2);
    });

    it('ends the call without writing an answer when the press no longer belongs to this owner and conversation', async () => {
      const ledger = pressLedger();
      const relay = await connect(ledger, '9006');
      sendTyped(relay, inputTextId(), 'Read my notes');
      await until(() => receipts(relay).length === 1, 'accepted receipt');
      ledger.forget();
      const closed = new Promise<number>(resolve => relay.browser.once('close', code => resolve(code)));

      speakReply(relay, 'resp_two', 'Here are your notes.');
      expect(await closed).toBe(1011);
      await callOver(relay);
      expect(ledger.messages.map(m => m.role)).toEqual(['dan']);
    });

    it('refuses a press the store says is aimed at another turn: draft kept, nothing sent, no pin, and one write on a later resend', async () => {
      const ledger = pressLedger();
      const relay = await connect(ledger, '9007');
      const noteRequest = vi.spyOn(relay.app.workContext, 'noteRequest');
      const id = inputTextId();
      ledger.state.fault = 'target';
      sendTyped(relay, id, 'Reschedule lunch');
      await until(() => receipts(relay).length === 1, 'conflict receipt');
      await settle(liveSockets);
      expect(rejected(relay, 'conflict')).toHaveLength(1);
      expect(ledger.state.attempts).toBe(1); // no automatic retry
      expect(ledger.messages).toEqual([]);
      expect(typedItems(relay)).toHaveLength(0);
      expect(noteRequest).not.toHaveBeenCalled();

      sendTyped(relay, id, 'Reschedule lunch');
      await until(() => receipts(relay).length === 2, 'accepted receipt');
      expect(receipts(relay)[1]).toMatchObject({ status: 'accepted', messageId: '1' });
      expect(typedItems(relay)).toHaveLength(1);
      expect(ledger.messages).toHaveLength(1);
      expect(noteRequest.mock.calls.map(call => call[1])).toEqual(['1']);
      expect(noteRequest.mock.calls[0]![2]).toBeDefined();
    });

    // History reads the press's answer from one canonical message. Only a reply the provider finished with `response.done` completed
    // and no tool call can be it; everything else Jarvis said for the press is kept, as its own message and never as the answer.
    describe('the one stored answer of a typed press', () => {
      const lookup: PiVoiceAgent = { async *stream() { yield 'Rain in Oslo.'; } };
      const answered = (ledger: ReturnType<typeof pressLedger>) =>
        ledger.messages.filter(m => m.sourceItemId === typedAnswerSourceItemId('1')).map(m => m.text);
      const spoken = (ledger: ReturnType<typeof pressLedger>) =>
        ledger.messages.filter(m => m.role === 'jarvis').map(m => m.text);
      /** The provider answers the relay's own Nth create, as it does the real one. */
      const open = (relay: Relay, createIndex: number, id: string) => {
        const tag = (responseCreates(relay)[createIndex]!.response as { metadata: { jarvis_create: string } }).metadata.jarvis_create;
        relay.sendUpstream({ type: 'response.created', response: { id, metadata: { jarvis_create: tag } } });
        relay.sendUpstream({ type: 'response.output_audio.delta', response_id: id, delta: Buffer.alloc(64, 3).toString('base64') });
      };
      const delta = (relay: Relay, id: string, text: string) =>
        relay.sendUpstream({ type: 'response.output_audio_transcript.delta', response_id: id, item_id: `out_${id}`, delta: text });
      const finish = (relay: Relay, id: string, transcript: string) => {
        relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: id, transcript });
        relay.sendUpstream({ type: 'response.done', response: { id, status: 'completed' } });
      };
      const press = async (relay: Relay, text: string) => {
        sendTyped(relay, inputTextId(), text);
        await until(() => receipts(relay).length === 1, 'accepted receipt');
      };

      it('is written once, from the finished reply, and a late duplicate of that reply changes nothing', async () => {
        const ledger = pressLedger();
        const relay = await startRelay(ledger.connect('9101'), idle, undefined, { headers: windowsHeaders });
        await press(relay, 'What is on today?');
        open(relay, 0, 'resp_final');
        delta(relay, 'resp_final', 'Nothing ');
        await settle(liveSockets);
        clock.runTo(clock.now() + 3_100);
        delta(relay, 'resp_final', 'before noon.');
        await settle(liveSockets);
        expect(spoken(ledger)).toEqual([]); // a reply still being spoken is not stored as the answer, or as a partial of it
        expect(ledger.state.answers).toBe(0);

        finish(relay, 'resp_final', 'Nothing before noon.');
        await until(() => answered(ledger).length === 1, 'answer stored');
        finish(relay, 'resp_final', 'Something else entirely.');
        relay.sendUpstream({ type: 'response.output_audio_transcript.delta', response_id: 'resp_final', item_id: 'out_late', delta: ' more' });
        await settle(liveSockets);
        expect(answered(ledger)).toEqual(['Nothing before noon.']);
        expect(spoken(ledger)).toEqual(['Nothing before noon.']);
        expect(ledger.state.answers).toBe(1);
      });

      it('leaves the spoken preamble before a lookup as its own message and gives the link to the reply that carries the result', async () => {
        const ledger = pressLedger();
        const relay = await startRelay(ledger.connect('9102'), lookup, undefined, { headers: windowsHeaders });
        await press(relay, 'What is the weather in Oslo?');
        open(relay, 0, 'resp_pre');
        relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: 'resp_pre', transcript: 'Let me check that.' });
        relay.sendUpstream(completedToolResponse('call_oslo', VOICE_TOOL_ASK_JARVIS, { request: 'What is the weather in Oslo?' }, 'resp_pre'));
        await until(() => outputOf(relay, 'oslo') !== undefined && responseCreates(relay).length === 2, 'lookup handed over');
        await until(() => spoken(ledger).length === 1, 'preamble stored');
        expect(answered(ledger)).toEqual([]);
        expect(ledger.state.answers).toBe(0);

        open(relay, 1, 'resp_result');
        finish(relay, 'resp_result', 'It rains in Oslo.');
        await until(() => answered(ledger).length === 1, 'answer stored');
        expect(spoken(ledger)).toEqual(['Let me check that.', 'It rains in Oslo.']);
        expect(answered(ledger)).toEqual(['It rains in Oslo.']);
        expect(ledger.state.answers).toBe(1);
        expect(ledger.messages.map(m => m.role)).toEqual(['dan', 'jarvis', 'jarvis']);
      });

      it('keeps a partial reply that was cut as its own message, with no answer, and a late finish of it claims nothing', async () => {
        const ledger = pressLedger();
        const relay = await startRelay(ledger.connect('9103'), idle, undefined, { headers: windowsHeaders });
        await press(relay, 'Tell me a story');
        open(relay, 0, 'resp_cut');
        delta(relay, 'resp_cut', 'Once upon ');
        await settle(liveSockets);
        clock.runTo(clock.now() + 3_100);
        delta(relay, 'resp_cut', 'a time');
        await settle(liveSockets);
        expect(ledger.messages.map(m => m.role)).toEqual(['dan']);

        relay.sendUpstream({ type: 'response.cancelled', response: { id: 'resp_cut' } });
        await until(() => spoken(ledger).length === 1, 'partial stored');
        finish(relay, 'resp_cut', 'Once upon a time there was a fox.');
        await settle(liveSockets);
        expect(spoken(ledger)).toEqual(['Once upon a time']);
        expect(answered(ledger)).toEqual([]);
        expect(ledger.state.answers).toBe(0);
        expect(responseCreates(relay)).toHaveLength(1); // nothing was asked for again
      });

      it('keeps the partial when the call ends mid-reply, and a resend after a restart is the stored press with nothing replayed or claimed', async () => {
        const ledger = pressLedger();
        const first = await startRelay(ledger.connect('9104'), idle, undefined, { headers: windowsHeaders });
        const id = inputTextId();
        sendTyped(first, id, 'Tell me a story');
        await until(() => receipts(first).length === 1, 'accepted receipt');
        open(first, 0, 'resp_lost');
        delta(first, 'resp_lost', 'Once upon ');
        await settle(liveSockets);
        clock.runTo(clock.now() + 3_100);
        delta(first, 'resp_lost', 'a time');
        await settle(liveSockets);
        expect(ledger.messages.map(m => m.role)).toEqual(['dan']);

        const closed = new Promise<void>(resolve => first.browser.once('close', () => resolve()));
        first.browser.close();
        await closed;
        await until(() => spoken(ledger).length === 1, 'partial stored at the end of the call');
        expect(spoken(ledger)).toEqual(['Once upon a time']);
        expect(answered(ledger)).toEqual([]);

        const second = await startRelay(ledger.connect('9104'), idle, undefined, { headers: windowsHeaders });
        sendTyped(second, id, 'Tell me a story');
        await until(() => receipts(second).length === 1, 'saved receipt');
        expect(receipts(second)[0]).toEqual({ type: 'jarvis.voice.input_text.receipt', clientMessageId: id, status: 'accepted', messageId: '1' });
        await settle(liveSockets);
        expect(typedItems(second)).toHaveLength(0);
        expect(responseCreates(second)).toHaveLength(0);
        expect(spoken(ledger)).toEqual(['Once upon a time']);
        expect(answered(ledger)).toEqual([]);
        expect(ledger.state.answers).toBe(0);
      });
    });

    // A joined correction is dormant: the relay stores Dan's words and offers them to the lookup, and no client is told to send one. The real
    // PiVoiceTurns is behind it; the provider is simulated with an agent whose single ordinary response never takes a held correction.
    describe('a stored correction of the lookup a typed press started', () => {
      const holdLookup = () => {
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const runs = { count: 0 };
        const agent = (takesCorrections = true): PiVoiceAgent => ({
          ...(takesCorrections ? { takesCorrections: true as const } : {}),
          async *stream() { runs.count += 1; await gate; yield 'It rains in Oslo.'; },
        });
        return { release, runs, agent };
      };
      const connectDesktop = (relay: Relay): WindowsOriginInput => {
        const lease = crypto.randomUUID();
        const connection = relay.broker.connect(relay.owner, () => true, false, lease);
        relay.broker.updateSnapshot(relay.owner, connection.sessionId, {
          device: { kind: 'desktop' }, windows: [], contextPanelOpen: true,
        }, lease);
        return { sessionId: connection.sessionId, surface: 'desktop' };
      };
      const sendJoined = (relay: Relay, clientMessageId: string, text: string, joins: string) =>
        relay.browser.send(JSON.stringify({ type: 'jarvis.voice.input_text', clientMessageId, text, joins }));
      const logged = (logs: string[], msg: string) => logs.flatMap(chunk => chunk.split('\n').filter(Boolean))
        .map(line => JSON.parse(line) as Record<string, unknown>).filter(record => record.msg === msg);
      const outcomes = (logs: string[]) => logged(logs, 'voice.typed_correction')
        .map(({ admission, outcome, reason }) => ({ admission, outcome, reason }));
      const roles = (ledger: ReturnType<typeof pressLedger>) => ledger.messages.map(m => `${m.role}:${m.text}`);
      /** The provider answers the relay's own Nth create the way the real one does, so the typed press owns the response. */
      const open = (relay: Relay, createIndex: number, id: string) => {
        const tag = (responseCreates(relay)[createIndex]!.response as { metadata: { jarvis_create: string } }).metadata.jarvis_create;
        relay.sendUpstream({ type: 'response.created', response: { id, metadata: { jarvis_create: tag } } });
        relay.sendUpstream({ type: 'response.output_audio.delta', response_id: id, delta: Buffer.alloc(64, 3).toString('base64') });
      };
      const startLookup = async (relay: Relay, runs: { count: number }, extra: Record<string, unknown> = {}) => {
        relay.browser.send(JSON.stringify({
          type: 'jarvis.voice.input_text', clientMessageId: inputTextId(), text: 'What is the weather in Oslo?', ...extra,
        }));
        await until(() => receipts(relay).length === 1, 'root receipt');
        open(relay, 0, 'resp_root');
        relay.sendUpstream(completedToolResponse('call_oslo', VOICE_TOOL_ASK_JARVIS, { request: 'What is the weather in Oslo?' }, 'resp_root'));
        await until(() => runs.count === 1, 'lookup running');
      };

      it('stores the words, cuts the sound at once and starts nothing, then ends too_late on an ordinary single response with the words kept', async () => {
        const ledger = pressLedger();
        const logs: string[] = [];
        const lookup = holdLookup();
        const relay = await startRelay(ledger.connect('9201'), lookup.agent(), logs, { headers: windowsHeaders, typedCorrections: true });
        expect(relay.received.find(e => e.type === 'jarvis.voice.control.ready')).toEqual({
          type: 'jarvis.voice.control.ready', workStop: true, joins: true,
        });
        await startLookup(relay, lookup.runs);

        const id = inputTextId();
        sendJoined(relay, id, 'I meant Bergen', '1');
        await until(() => receipts(relay).length === 2, 'correction receipt');
        expect(receipts(relay)[1]).toEqual({ type: 'jarvis.voice.input_text.receipt', clientMessageId: id, status: 'accepted', messageId: '2' });
        expect(roles(ledger)).toEqual(['dan:What is the weather in Oslo?', 'dan:I meant Bergen']);
        expect(ledger.receiptOf(relay.owner, '2')?.turnId).toBe('1');
        // Not a new turn: no item, no response and no second lookup were started for it, and the sound it cut did not touch the lookup.
        expect(typedItems(relay)).toHaveLength(1);
        expect(responseCreates(relay)).toHaveLength(1);
        expect(lookup.runs.count).toBe(1);
        expect(logged(logs, 'voice.playback_interrupted').map(record => record.reason)).toEqual(['typed_input']);
        expect(outcomes(logs)).toEqual([{ admission: 'admitted', outcome: undefined, reason: undefined }]);

        lookup.release();
        await until(() => outcomes(logs).length === 2, 'correction outcome');
        expect(outcomes(logs)[1]).toEqual({ admission: undefined, outcome: 'too_late', reason: 'turn_ended' });
        await until(() => outputOf(relay, 'oslo') !== undefined && responseCreates(relay).length === 2, 'lookup result handed over');
        expect(lookup.runs.count).toBe(1);
        expect(roles(ledger)).toEqual(['dan:What is the weather in Oslo?', 'dan:I meant Bergen']);

        open(relay, 1, 'resp_result');
        relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: 'resp_result', transcript: 'It rains in Oslo.' });
        relay.sendUpstream({ type: 'response.done', response: { id: 'resp_result', status: 'completed' } });
        await until(() => ledger.state.answers === 1, 'answer stored');
        expect(roles(ledger)).toEqual(['dan:What is the weather in Oslo?', 'dan:I meant Bergen', 'jarvis:It rains in Oslo.']);
        expect(JSON.stringify(logs)).not.toContain('Bergen');
        expect(ledger.state.marks).toBe(0); // a correction's outcome is never proof that its press was not dispatched
      });

      it('offers nothing when the lookup settled or the call ended while the words were being stored, and keeps the words without marking anything', async () => {
        const ledger = pressLedger();
        const logs: string[] = [];
        const lookup = holdLookup();
        const relay = await startRelay(ledger.connect('9207'), lookup.agent(), logs, { headers: windowsHeaders, typedCorrections: true });
        await startLookup(relay, lookup.runs);

        // The lookup is advertised and running when the frame is accepted; it ends before storage finishes.
        let release!: () => void;
        ledger.state.gate = new Promise<void>(resolve => { release = resolve; });
        sendJoined(relay, inputTextId(), 'I meant Bergen', '1');
        await until(() => ledger.state.attempts === 2, 'correction save started');
        lookup.release();
        await until(() => outputOf(relay, 'oslo') !== undefined, 'lookup result handed over');
        release();
        delete ledger.state.gate;
        await until(() => receipts(relay).length === 2, 'correction receipt');
        expect(receipts(relay)[1]).toMatchObject({ status: 'accepted', messageId: '2' });
        expect(outcomes(logs)).toEqual([{ admission: 'refused', outcome: 'refused', reason: 'no_running_turn' }]);
        expect(roles(ledger)).toEqual(['dan:What is the weather in Oslo?', 'dan:I meant Bergen']);
        expect(lookup.runs.count).toBe(1);

        // A call that ends while a correction is stored keeps the words and offers nothing; it is not recorded as never dispatched.
        const endedLedger = pressLedger();
        const endedLogs: string[] = [];
        const endedLookup = holdLookup();
        const ended = await startRelay(endedLedger.connect('9208'), endedLookup.agent(), endedLogs, { headers: windowsHeaders, typedCorrections: true });
        await startLookup(ended, endedLookup.runs);
        let releaseEnded!: () => void;
        endedLedger.state.gate = new Promise<void>(resolve => { releaseEnded = resolve; });
        sendJoined(ended, inputTextId(), 'I meant Bergen', '1');
        await until(() => endedLedger.state.attempts === 2, 'correction save started');
        ended.browser.close();
        await settle(liveSockets);
        releaseEnded();
        delete endedLedger.state.gate;
        endedLookup.release();
        await until(() => endedLedger.messages.length === 2, 'correction committed');
        await settle(liveSockets);
        expect(roles(endedLedger)).toEqual(['dan:What is the weather in Oslo?', 'dan:I meant Bergen']);
        expect(outcomes(endedLogs)).toEqual([]);
        expect(endedLedger.state.marks).toBe(0);
      });

      it('keeps the words and says so when the provider cannot take a correction, the lookup is not running or the Mail selection changed', async () => {
        const ledger = pressLedger();
        const logs: string[] = [];
        const lookup = holdLookup();
        const relay = await startRelay(ledger.connect('9202'), lookup.agent(false), logs, { headers: windowsHeaders, typedCorrections: true });
        await startLookup(relay, lookup.runs);
        sendJoined(relay, inputTextId(), 'I meant Bergen', '1');
        await until(() => receipts(relay).length === 2, 'correction receipt');
        await until(() => outcomes(logs).length === 2, 'correction outcome');
        expect(outcomes(logs)).toEqual([
          { admission: 'refused', outcome: undefined, reason: undefined },
          { admission: undefined, outcome: 'refused', reason: 'unsupported' },
        ]);
        expect(roles(ledger)).toEqual(['dan:What is the weather in Oslo?', 'dan:I meant Bergen']);
        lookup.release();

        const noLookup = pressLedger();
        const quietLogs: string[] = [];
        const quiet = await startRelay(noLookup.connect('9203'), idle, quietLogs, { headers: windowsHeaders, typedCorrections: true });
        sendTyped(quiet, inputTextId(), 'Tell me about Oslo');
        await until(() => receipts(quiet).length === 1, 'root receipt');
        open(quiet, 0, 'resp_plain');
        sendJoined(quiet, inputTextId(), 'Actually Bergen', '1');
        await until(() => receipts(quiet).length === 2, 'correction receipt');
        expect(receipts(quiet)[1]).toMatchObject({ status: 'accepted', messageId: '2' });
        expect(outcomes(quietLogs)).toEqual([{ admission: 'refused', outcome: 'refused', reason: 'no_running_turn' }]);
        expect(roles(noLookup)).toEqual(['dan:Tell me about Oslo', 'dan:Actually Bergen']);
        expect(typedItems(quiet)).toHaveLength(1);
        expect(responseCreates(quiet)).toHaveLength(1);
        expect(ledger.state.marks + noLookup.state.marks).toBe(0);
      });

      it('offers it only against the Mail selection the lookup started with and never copies one over the other', async () => {
        const ledger = pressLedger();
        const logs: string[] = [];
        const lookup = holdLookup();
        const relay = await startRelay(ledger.connect('9204'), lookup.agent(), logs, { headers: windowsHeaders, typedCorrections: true });
        relay.app.mailService = { google: {} as never };
        const windowsOrigin = connectDesktop(relay);
        const mailSelection = { accountId: 'account', threadId: 'thread', messageId: 'syntheticPrivateMailId', revision: 'v1' };
        await startLookup(relay, lookup.runs, { windowsOrigin, mailSelection });

        sendJoined(relay, inputTextId(), 'Only the first paragraph', '1');
        await until(() => receipts(relay).length === 2, 'first correction receipt');
        expect(outcomes(logs)).toEqual([{ admission: 'admitted', outcome: undefined, reason: undefined }]);

        relay.browser.send(JSON.stringify({
          type: 'jarvis.voice.windows.context', revision: 1, windowsOrigin, mailSelection: { ...mailSelection, messageId: 'otherPrivateMailId' },
        }));
        await until(() => relay.received.some(e => e.type === 'jarvis.voice.windows.context.result' && e.revision === 1), 'context ack');
        sendJoined(relay, inputTextId(), 'And the second', '1');
        await until(() => receipts(relay).length === 3, 'second correction receipt');
        expect(outcomes(logs).at(-1)).toEqual({ admission: 'refused', outcome: 'refused', reason: 'origin_mismatch' });
        expect(roles(ledger).slice(1)).toEqual(['dan:Only the first paragraph', 'dan:And the second']);
        expect(JSON.stringify([logs, relay.upstreamEvents])).not.toContain('PrivateMailId');
        lookup.release();
      });

      it('refuses a name the store does not back with nothing stored and the draft kept, and is invalid when joins is not offered', async () => {
        const ledger = pressLedger();
        const logs: string[] = [];
        const relay = await startRelay(ledger.connect('9205'), idle, logs, { headers: windowsHeaders, typedCorrections: true });
        sendJoined(relay, inputTextId(), 'Actually Bergen', '99');
        await until(() => rejected(relay, 'conflict').length === 1, 'conflict receipt');
        expect(ledger.messages).toEqual([]);
        expect(outcomes(logs)).toEqual([]);
        expect(typedItems(relay)).toHaveLength(0);

        const defaults = pressLedger();
        const plain = await startRelay(defaults.connect('9206'), idle, undefined, { headers: windowsHeaders });
        expect(plain.received.find(e => e.type === 'jarvis.voice.control.ready')).toEqual({ type: 'jarvis.voice.control.ready', workStop: true });
        sendTyped(plain, inputTextId(), 'Tell me about Oslo');
        await until(() => receipts(plain).length === 1, 'root receipt');
        sendJoined(plain, inputTextId(), 'Actually Bergen', '1');
        await until(() => rejected(plain, 'invalid').length === 1, 'invalid receipt');
        expect(defaults.messages.map(m => m.text)).toEqual(['Tell me about Oslo']);
      });
    });

    describe('with another adapter (Live) saving through the same receipts', () => {
      const connectDesktop = (relay: Relay): WindowsOriginInput => {
        const lease = crypto.randomUUID();
        const connection = relay.broker.connect(relay.owner, () => true, false, lease);
        relay.broker.updateSnapshot(relay.owner, connection.sessionId, {
          device: { kind: 'desktop' }, windows: [], contextPanelOpen: true,
        }, lease);
        return { sessionId: connection.sessionId, surface: 'desktop' };
      };
      const mailSelection = { accountId: 'account', threadId: 'thread', messageId: 'syntheticPrivateMailId', revision: 'v1' };
      const context = (fields: Parameters<typeof voicePressContext>[0]) => voicePressContext(fields)!;

      it('recovers the saved root on a reconnect without joins and refuses the same id aimed at another turn, dispatching neither', async () => {
        const ledger = pressLedger();
        const relay = await connect(ledger, '9008');
        const noteRequest = vi.spyOn(relay.app.workContext, 'noteRequest');
        sendTyped(relay, inputTextId(), 'Start the report');
        await until(() => receipts(relay).length === 1, 'root receipt');
        expect(receipts(relay)[0]).toMatchObject({ status: 'accepted', messageId: '1' });
        expect(noteRequest).toHaveBeenCalledTimes(1);

        // Live corrects the root while it is still unanswered, as the store allows; only then is the root answered, so a resend is not refused as busy.
        const live = ledger.connect('9008');
        const id = inputTextId();
        const press = { owner: relay.owner, id, sessionId: '9008', text: 'Make it shorter', joins: '1' };
        const stored = await saveVoicePress(live, press);
        if (stored.status !== 'stored') throw new Error(`expected stored, got ${stored.status}`);
        speakReply(relay, 'resp_root', 'Started.');
        await until(() => ledger.state.answers === 1, 'root answer saved');
        const saved = { messageId: stored.message.id, sessionId: '9008', turnId: '1' };
        expect(await saveVoicePress(live, { ...press, joins: '9' })).toEqual({ status: 'conflict', reason: 'target' });
        expect(await saveVoicePress(live, press)).toEqual({ status: 'saved', saved });
        const withoutJoins = { owner: press.owner, id: press.id, sessionId: press.sessionId, text: press.text };
        expect(await saveVoicePress(live, withoutJoins)).toEqual({ status: 'saved', saved });
        expect(ledger.messages.filter(m => m.role === 'dan').map(m => m.text)).toEqual(['Start the report', 'Make it shorter']);

        // The same id and words without joins from the relay's side find the stored press and echo it, and that is
        // storage only. It sends nothing upstream and binds no stop, because it did not accept the request.
        sendTyped(relay, id, 'Make it shorter');
        await until(() => receipts(relay).length === 2, 'saved receipt');
        expect(receipts(relay)[1]).toEqual({ type: 'jarvis.voice.input_text.receipt', clientMessageId: id, status: 'accepted', messageId: stored.message.id });
        await settle(liveSockets);
        expect(typedItems(relay)).toHaveLength(1); // only the root's
        expect(responseCreates(relay)).toHaveLength(1);
        expect(noteRequest).toHaveBeenCalledTimes(1);
        expect(ledger.messages.filter(m => m.role === 'dan')).toHaveLength(2);
      });

      it('hashes the Windows origin and Mail selection the way Live does, and refuses a different origin or Mail revision as other words', async () => {
        const ledger = pressLedger();
        const relay = await connect(ledger, '9009');
        relay.app.mailService = { google: {} as never };
        const windowsOrigin = connectDesktop(relay);
        const id = inputTextId();
        relay.browser.send(JSON.stringify({
          type: 'jarvis.voice.input_text', clientMessageId: id, text: 'Summarise this mail', windowsOrigin, mailSelection,
        }));
        await until(() => receipts(relay).length === 1, 'accepted receipt');
        expect(receipts(relay)[0]).toMatchObject({ status: 'accepted', messageId: '1' });

        const live = ledger.connect('9009');
        const press = {
          owner: relay.owner, id, sessionId: '9009', text: 'Summarise this mail',
          context: context({ windowsOrigin, mailSelection }),
        };
        expect(await saveVoicePress(live, press)).toMatchObject({ status: 'saved', saved: { messageId: '1' } });
        expect(await saveVoicePress(live, {
          ...press, context: context({ windowsOrigin: { ...windowsOrigin, sessionId: crypto.randomUUID() }, mailSelection }),
        })).toEqual({ status: 'conflict', reason: 'payload' });
        expect(await saveVoicePress(live, {
          ...press, context: context({ windowsOrigin, mailSelection: { ...mailSelection, revision: 'v2' } }),
        })).toEqual({ status: 'conflict', reason: 'payload' });
        expect(await saveVoicePress(live, { ...press, context: context({ windowsOrigin }) }))
          .toEqual({ status: 'conflict', reason: 'payload' });
        expect(ledger.messages).toHaveLength(1);
      });

      it('replays a resend of its own press that names nothing or the same context, and refuses another context under the same id', async () => {
        const ledger = pressLedger();
        const relay = await connect(ledger, '9010');
        relay.app.mailService = { google: {} as never };
        const windowsOrigin = connectDesktop(relay);
        const noteRequest = vi.spyOn(relay.app.workContext, 'noteRequest');
        const id = inputTextId();
        const send = (fields: Record<string, unknown> = {}) => relay.browser.send(JSON.stringify({
          type: 'jarvis.voice.input_text', clientMessageId: id, text: 'Summarise this mail', ...fields,
        }));
        send({ windowsOrigin, mailSelection });
        await until(() => receipts(relay).length === 1, 'accepted receipt');
        const accepted = receipts(relay)[0];
        expect(accepted).toMatchObject({ status: 'accepted', messageId: '1' });

        // A resend that asserts nothing, or the same binding again, is the press it was.
        send();
        send({ windowsOrigin, mailSelection });
        send({ mailSelection });
        await until(() => receipts(relay).length === 4, 'replayed receipts');
        expect(receipts(relay).slice(1)).toEqual([accepted, accepted, accepted]);

        // The same words under another named context are another press, whatever the text hash says: nothing is replayed or redone.
        const changed = [
          { mailSelection: { ...mailSelection, revision: 'v2' } },
          { mailSelection: { ...mailSelection, messageId: 'otherSyntheticMailId' } },
          { mailSelection: { not: 'a selection' } },
          { mailSelection: null },
          { windowsOrigin: { ...windowsOrigin, sessionId: crypto.randomUUID() } },
          { windowsOrigin: { ...windowsOrigin, surface: 'widget' } },
          { windowsOrigin: { not: 'an origin' } },
        ];
        for (const fields of changed) send(fields);
        await until(() => receipts(relay).length === 4 + changed.length, 'refused receipts');
        await settle(liveSockets);
        expect(rejected(relay, 'conflict')).toHaveLength(changed.length);
        expect(receipts(relay).filter(r => r.status === 'accepted')).toEqual([accepted, accepted, accepted, accepted]);
        expect(ledger.messages).toHaveLength(1);
        expect(typedItems(relay)).toHaveLength(1);
        expect(noteRequest).toHaveBeenCalledTimes(1);
        expect(relay.browser.readyState).toBe(1);
      });

      it('closes the call, leaving the receipt unknown, for a resend naming another context while the first save is pending', async () => {
        const ledger = pressLedger();
        const relay = await connect(ledger, '9011');
        relay.app.mailService = { google: {} as never };
        const windowsOrigin = connectDesktop(relay);
        let release!: () => void;
        ledger.state.gate = new Promise<void>(resolve => { release = resolve; });
        const id = inputTextId();
        const send = (fields: Record<string, unknown>) => relay.browser.send(JSON.stringify({
          type: 'jarvis.voice.input_text', clientMessageId: id, text: 'Summarise this mail', ...fields,
        }));
        send({ windowsOrigin, mailSelection });
        await until(() => ledger.state.attempts === 1, 'press save started');
        const closed = new Promise<number>(resolve => relay.browser.once('close', code => resolve(code)));
        send({ windowsOrigin, mailSelection: { ...mailSelection, revision: 'v2' } });
        await settle(liveSockets);
        // The end of the call waits for the pending save, which commits but is never answered.
        release();
        delete ledger.state.gate;
        expect(await closed).toBe(1008);
        await settle(liveSockets);
        expect(receipts(relay)).toEqual([]);
        expect(ledger.messages).toHaveLength(1);
        expect(typedItems(relay)).toHaveLength(0);
      });
    });

    describe('a typed press names no earlier press, and a resend is the press it was', () => {
      const open = (conversationId: string, ledger: ReturnType<typeof pressLedger>, headers = windowsHeaders) =>
        startRelay(ledger.connect(conversationId), idle, undefined, { headers, interruptResponse: true });
      const sendJoined = (relay: Relay, clientMessageId: string, text: string) =>
        relay.browser.send(JSON.stringify({ type: 'jarvis.voice.input_text', clientMessageId, text, joins: '1' }));

      it.each([
        ['a Windows call', windowsHeaders],
        ['an iPhone call', iphoneHeaders],
      ] as const)('takes no joins on %s: an invalid frame, with nothing stored, sent or pinned, even for an id it already accepted', async (_name, headers) => {
        const ledger = pressLedger();
        const relay = await open('9031', ledger, headers);
        const noteRequest = vi.spyOn(relay.app.workContext, 'noteRequest');
        const root = inputTextId();
        sendTyped(relay, root, 'Book a table at seven');
        await until(() => receipts(relay).length === 1, 'root receipt');
        const accepted = receipts(relay)[0];

        sendJoined(relay, inputTextId(), 'Make it eight');
        sendJoined(relay, root, 'Book a table at seven');
        await until(() => receipts(relay).length === 3, 'invalid receipts');
        await settle(liveSockets);
        expect(rejected(relay, 'invalid')).toHaveLength(2);
        expect(receipts(relay)[0]).toEqual(accepted);
        expect(ledger.state.attempts).toBe(1);
        expect(ledger.messages).toHaveLength(1);
        expect(typedItems(relay)).toHaveLength(1);
        expect(noteRequest).toHaveBeenCalledTimes(1);
        expect(relay.browser.readyState).toBe(1);
      });

      it('closes the call, and leaves the receipt unknown, for joins on an id whose first save is still pending', async () => {
        const ledger = pressLedger();
        const relay = await open('9033', ledger);
        let release!: () => void;
        ledger.state.gate = new Promise<void>(resolve => { release = resolve; });
        const id = inputTextId();
        sendTyped(relay, id, 'Book a table at seven');
        await until(() => ledger.state.attempts === 1, 'press save started');
        const closed = new Promise<number>(resolve => relay.browser.once('close', code => resolve(code)));
        sendJoined(relay, id, 'Book a table at seven');
        await settle(liveSockets);
        release();
        delete ledger.state.gate;
        expect(await closed).toBe(1008);
        await settle(liveSockets);
        expect(receipts(relay)).toEqual([]);
        expect(ledger.messages).toHaveLength(1);
        expect(typedItems(relay)).toHaveLength(0);
      });
    });

    describe('between the commit and the dispatch', () => {
      const endMidSave = async (ledger: ReturnType<typeof pressLedger>, conversationId: string, id: string, fault?: LedgerFault) => {
        const first = await connect(ledger, conversationId);
        const noteRequest = vi.spyOn(first.app.workContext, 'noteRequest');
        let release!: () => void;
        ledger.state.gate = new Promise<void>(resolve => { release = resolve; });
        if (fault) ledger.state.fault = fault;
        sendTyped(first, id, 'Send the invoice');
        await until(() => ledger.state.attempts === 1, 'press save started');
        first.browser.close();
        await settle(liveSockets);
        release();
        delete ledger.state.gate;
        await until(() => ledger.messages.length === 1, 'press committed');
        return { first, noteRequest };
      };

      it('commits a press whose call ends while it is being saved, sends and pins nothing, records it as never dispatched and answers a resend from storage alone', async () => {
        const ledger = pressLedger();
        const id = inputTextId();
        const { first, noteRequest } = await endMidSave(ledger, '9021', id);
        await until(() => ledger.state.recorded === 1, 'never-dispatched record');
        await settle(liveSockets);
        expect(typedItems(first)).toHaveLength(0);
        expect(responseCreates(first)).toHaveLength(0);
        expect(noteRequest).not.toHaveBeenCalled();
        expect(receipts(first)).toEqual([]);
        // The first writer records it once, from the stored message, as the owner and conversation it was authenticated with.
        expect(ledger.state.markInputs).toEqual([{ owner: first.owner, sessionId: '9021', requestMessageId: '1' }]);

        // A resend is still answered `saved`: storage is the receipt, the mark adds evidence for History and this replay only.
        const second = await connect(ledger, '9021');
        sendTyped(second, id, 'Send the invoice');
        await until(() => receipts(second).length === 1, 'saved receipt');
        expect(receipts(second)[0]).toEqual({ type: 'jarvis.voice.input_text.receipt', clientMessageId: id, status: 'accepted', messageId: '1' });
        await settle(liveSockets);
        expect(typedItems(second)).toHaveLength(0);
        expect(responseCreates(second)).toHaveLength(0);
        expect(ledger.messages).toHaveLength(1);
        expect(ledger.state.marks).toBe(1);
        expect(await saveVoicePress(ledger.connect('9021'), { owner: first.owner, id, sessionId: '9021', text: 'Send the invoice' }))
          .toEqual({ status: 'saved', saved: { messageId: '1', sessionId: '9021', turnId: '1', dispatch: 'undispatched' } });
        // No new frame tells a device a reply is unavailable: the relay's reply.unavailable stays the live turn's own, never a replay.
        expect([...first.received, ...second.received].filter(e => e.type === 'jarvis.voice.reply.unavailable')).toEqual([]);
      });

      it('leaves the press unknown, with no retry and no failed close, when the record cannot be written', async () => {
        const ledger = pressLedger();
        const logs: string[] = [];
        const id = inputTextId();
        ledger.state.markFault = 'throw';
        const first = await connect(ledger, '9027', logs);
        let release!: () => void;
        ledger.state.gate = new Promise<void>(resolve => { release = resolve; });
        sendTyped(first, id, 'Send the invoice');
        await until(() => ledger.state.attempts === 1, 'press save started');
        first.browser.close();
        await settle(liveSockets);
        release();
        delete ledger.state.gate;
        await until(() => ledger.state.marks === 1, 'record attempted');
        await settle(liveSockets);
        expect(ledger.state.marks).toBe(1);
        expect(ledger.state.recorded).toBe(0);
        await until(() => logs.join('').includes('"outcome":"unrecorded"'), 'record failure logged');
        expect(logs.join('')).not.toContain('Timeout waiting for the receipt lock');

        const second = await connect(ledger, '9027');
        sendTyped(second, id, 'Send the invoice');
        await until(() => receipts(second).length === 1, 'saved receipt');
        expect(receipts(second)[0]).toMatchObject({ status: 'accepted', messageId: '1' });
        expect(await saveVoicePress(ledger.connect('9027'), { owner: first.owner, id, sessionId: '9027', text: 'Send the invoice' }))
          .toEqual({ status: 'saved', saved: { messageId: '1', sessionId: '9027', turnId: '1' } });
        expect(typedItems(second)).toHaveLength(0);
        expect(ledger.state.marks).toBe(1);
      });

      it('never records a press whose save ended unknown, whose replay found it stored or that was handed to the model', async () => {
        // A save that committed and then lost its answer after the call ended: it may have been the first writer, and it may not.
        const lost = pressLedger();
        const lostId = inputTextId();
        const { first: lostFirst } = await endMidSave(lost, '9028', lostId, 'lose_ack');
        await settle(liveSockets);
        expect(lost.state.marks).toBe(0);
        expect(typedItems(lostFirst)).toHaveLength(0);

        // A press this call stored and dispatched, whose call then ends.
        const sent = pressLedger();
        const sentId = inputTextId();
        const dispatched = await connect(sent, '9029');
        sendTyped(dispatched, sentId, 'Send the invoice');
        await until(() => receipts(dispatched).length === 1, 'accepted receipt');
        expect(typedItems(dispatched)).toHaveLength(1);
        dispatched.browser.close();
        await settle(liveSockets);
        expect(sent.state.marks).toBe(0);

        // A replay of a stored press whose call ends before the replay is answered is `saved`: only the first writer may record.
        const replayed = await connect(sent, '9029');
        let release!: () => void;
        sent.state.gate = new Promise<void>(resolve => { release = resolve; });
        sendTyped(replayed, sentId, 'Send the invoice');
        await until(() => sent.state.attempts === 2, 'replay started');
        replayed.browser.close();
        await settle(liveSockets);
        release();
        delete sent.state.gate;
        await settle(liveSockets);
        expect(sent.state.marks).toBe(0);
        expect(sent.state.recorded).toBe(0);
        expect(typedItems(replayed)).toHaveLength(0);
      });

      it('ends a call whose reply cannot be saved with a retryable close, records nothing, and never dispatches or repeats the press', async () => {
        const ledger = pressLedger();
        const id = inputTextId();
        const first = await connect(ledger, '9030');
        sendTyped(first, id, 'Read my notes');
        await until(() => receipts(first).length === 1, 'accepted receipt');
        expect(typedItems(first)).toHaveLength(1);
        ledger.state.answerFault = 'throw';
        const closed = new Promise<number>(resolve => first.browser.once('close', code => resolve(code)));
        speakReply(first, 'resp_notes', 'Here are your notes.');
        expect(await closed).toBe(1011);
        await callOver(first);
        await settle(liveSockets);
        // The press went to the model, so it is not recorded as never dispatched, and nothing in the call is run a second time.
        expect(ledger.state.marks).toBe(0);
        expect(typedItems(first)).toHaveLength(1);
        expect(first.received.filter(e => e.type === 'jarvis.voice.reply.unavailable')).toEqual([]);

        const second = await connect(ledger, '9030');
        sendTyped(second, id, 'Read my notes');
        await until(() => receipts(second).length === 1, 'saved receipt');
        expect(receipts(second)[0]).toMatchObject({ status: 'accepted', messageId: '1' });
        await settle(liveSockets);
        expect(typedItems(second)).toHaveLength(0);
        expect(responseCreates(second)).toHaveLength(0);
        expect(ledger.state.marks).toBe(0);
      });
    });

    describe('the sound and the press', () => {
      const pcm = (seconds: number) => Buffer.alloc(seconds * 48_000, 3).toString('base64');
      const cancelledIds = (relay: Relay) =>
        relay.received.filter(e => e.type === 'jarvis.voice.response.cancelled').map(e => e.responseId);
      const startPlaying = async (ledger: ReturnType<typeof pressLedger>, conversationId: string) => {
        const relay = await startRelay(ledger.connect(conversationId), idle, undefined, { headers: windowsHeaders, interruptResponse: true });
        relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
        await speakTurn(relay, 'item_count', 'Count to 10');
        relay.sendUpstream({ type: 'response.created', response: { id: 'resp_count' } });
        relay.sendUpstream({ type: 'response.output_audio.delta', response_id: 'resp_count', delta: pcm(5) });
        relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: 'resp_count', transcript: 'One, two, three, four, five.' });
        relay.sendUpstream({ type: 'response.done', response: { id: 'resp_count', status: 'completed' } });
        await until(() => relay.received.some(e => e.type === 'jarvis.voice.response.completed'), 'reply completed');
        return relay;
      };

      it('cuts the playing sound as soon as a new Send is accepted, before its press is stored, and sends the item only once stored', async () => {
        const ledger = pressLedger();
        const relay = await startPlaying(ledger, '9022');
        let release!: () => void;
        ledger.state.gate = new Promise<void>(resolve => { release = resolve; });
        sendTyped(relay, inputTextId(), 'Stop counting');
        await until(() => ledger.state.attempts === 1, 'press save started');
        await until(() => cancelledIds(relay).length === 1, 'sound cut');
        expect(typedItems(relay)).toHaveLength(0);
        expect(receipts(relay)).toEqual([]);

        release();
        delete ledger.state.gate;
        await until(() => receipts(relay).length === 1, 'accepted receipt');
        expect(receipts(relay)[0]).toMatchObject({ status: 'accepted' });
        expect(typedItems(relay)).toHaveLength(1);
        expect(cancelledIds(relay)).toHaveLength(1);
      });

      it('leaves the playing sound alone when this call is sent an id it already knows, a replay or other words, and still cuts for a new Send', async () => {
        const ledger = pressLedger();
        const relay = await connect(ledger, '9027');
        relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
        const id = inputTextId();
        sendTyped(relay, id, 'Add oat milk');
        await until(() => receipts(relay).length === 1, 'accepted receipt');
        // The model answers the press and the reply is still playing on the device.
        const tag = (responseCreates(relay)[0]!.response as { metadata: { jarvis_create: string } }).metadata.jarvis_create;
        relay.sendUpstream({ type: 'response.created', response: { id: 'resp_milk', metadata: { jarvis_create: tag } } });
        relay.sendUpstream({ type: 'response.output_audio.delta', response_id: 'resp_milk', delta: pcm(5) });
        relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: 'resp_milk', transcript: 'Added oat milk.' });
        relay.sendUpstream({ type: 'response.done', response: { id: 'resp_milk', status: 'completed' } });
        await until(() => relay.received.some(e => e.type === 'jarvis.voice.response.completed'), 'reply completed');
        const saves = ledger.state.attempts;

        sendTyped(relay, id, 'Add oat milk');
        await until(() => receipts(relay).length === 2, 'replayed receipt');
        sendTyped(relay, id, 'Add almond milk');
        await until(() => receipts(relay).length === 3, 'conflict receipt');
        await settle(liveSockets);
        expect(receipts(relay)[1]).toEqual(receipts(relay)[0]);
        expect(rejected(relay, 'conflict')).toHaveLength(1);
        expect(cancelledIds(relay)).toEqual([]);
        expect(relay.upstreamEvents.filter(e => e.type === 'response.cancel')).toHaveLength(0);
        expect(ledger.state.attempts).toBe(saves);

        // The same sound is cut at once by a Send that is new: the cut is not disabled, it is just not triggered by a known id.
        sendTyped(relay, inputTextId(), 'Add rye bread');
        await until(() => cancelledIds(relay).length === 1, 'sound cut by a new Send');
        await until(() => receipts(relay).length === 4, 'accepted receipt');
        expect(receipts(relay)[3]).toMatchObject({ status: 'accepted' });
      });

      it.each([
        { fault: 'lose_ack', cuts: false },
        { fault: 'throw', cuts: true },
      ] as const)('on a resend of an id that ended with $fault, cuts a newer reply only where the resend is the one that stores', async ({ fault, cuts }) => {
        const ledger = pressLedger();
        const relay = await connect(ledger, '9023');
        const id = inputTextId();
        ledger.state.fault = fault;
        sendTyped(relay, id, 'Move the dentist');
        await until(() => receipts(relay).length === 1, 'unknown outcome receipt');
        expect(rejected(relay, 'unavailable')).toHaveLength(1);

        relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
        await speakTurn(relay, 'item_count', 'Count to 10');
        relay.sendUpstream({ type: 'response.created', response: { id: 'resp_count' } });
        relay.sendUpstream({ type: 'response.output_audio.delta', response_id: 'resp_count', delta: pcm(5) });
        relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: 'resp_count', transcript: 'One, two, three.' });
        relay.sendUpstream({ type: 'response.done', response: { id: 'resp_count', status: 'completed' } });
        await until(() => relay.received.some(e => e.type === 'jarvis.voice.response.completed'), 'reply completed');

        sendTyped(relay, id, 'Move the dentist');
        await until(() => receipts(relay).length === 2, 'second receipt');
        expect(receipts(relay)[1]).toMatchObject({ status: 'accepted', messageId: expect.any(String) });
        expect(cancelledIds(relay)).toHaveLength(cuts ? 1 : 0);
        expect(relay.upstreamEvents.filter(e => e.type === 'response.cancel')).toHaveLength(0);
        expect(typedItems(relay)).toHaveLength(cuts ? 1 : 0);
      });

      // The first-seen limitation, not an accepted behaviour: this relay has no memory of an id an earlier call stored, and telling it from a
      // new Send needs a store read, which a new Send must not wait for. Whether the sound of this call is cut for such an id is therefore not
      // asserted here, and clients never post an old press into a new call (they reconcile it by its original History entry). What
      // is asserted is the part the relay can guarantee: the resend stores, sends, pins and retargets nothing, and the receipt stays untouched.
      it('answers a stale resend from the store and stores, sends, pins and retargets nothing', async () => {
        const ledger = pressLedger();
        const earlier = await connect(ledger, '9025');
        const id = inputTextId();
        sendTyped(earlier, id, 'Move the dentist');
        await until(() => receipts(earlier).length === 1, 'accepted receipt');
        earlier.browser.close();
        await settle(liveSockets);

        const relay = await startPlaying(ledger, '9026');
        const noteRequest = vi.spyOn(relay.app.workContext, 'noteRequest');
        sendTyped(relay, id, 'Move the dentist');
        await until(() => receipts(relay).length === 1, 'conflict receipt');
        await settle(liveSockets);
        expect(rejected(relay, 'conflict')).toHaveLength(1);
        // The spoken turn the call is playing was stored too; the resent text exists once, in the conversation it was first stored in.
        expect(ledger.messages.filter(m => m.text === 'Move the dentist')).toHaveLength(1);
        expect(typedItems(relay)).toHaveLength(0);
        expect(noteRequest).not.toHaveBeenCalled();
        expect(await saveVoicePress(ledger.connect('9025'), { owner: relay.owner, id, sessionId: '9025', text: 'Move the dentist' }))
          .toEqual({ status: 'saved', saved: { messageId: '1', sessionId: '9025', turnId: '1' } });

        // Dan's draft is still his to send on this call, under a new id, as an independent message.
        sendTyped(relay, inputTextId(), 'Move the dentist');
        await until(() => receipts(relay).length === 2, 'accepted receipt');
        expect(receipts(relay)[1]).toMatchObject({ status: 'accepted' });
        const freshId = receipts(relay)[1]?.messageId;
        expect(freshId).not.toBe('1');
        expect(noteRequest.mock.calls.map(call => call[1])).toEqual([freshId]);
        expect(ledger.messages.filter(m => m.text === 'Move the dentist')).toHaveLength(2);
      });
    });
  });
});

describe('a verified read when the model wrote no final text', () => {
  const scope: CalendarReadScope = {
    start: new Date('2026-03-09T23:00:00Z'), end: new Date('2026-03-10T23:00:00Z'), timeZone: 'Europe/Copenhagen', today: true,
  };
  const review = { subject: 'Design Review', allDay: false, start: '2026-03-10T13:00:00Z', end: '2026-03-10T13:30:00Z' };
  const holiday = { subject: 'Team holiday', allDay: true, start: '2026-03-10', end: '2026-03-11' };
  const wordsFor = (result: Record<string, unknown>, readScope = scope) =>
    calendarReadout({ timeZone: scope.timeZone, ...result }, readScope)!;
  const agenda = wordsFor({ events: [review, holiday] });
  const emptyDay = wordsFor({ events: [] });
  const unreadable = wordsFor({ events: [], partial: true });
  const incomplete = wordsFor({ events: [review], partial: true });
  const noMatch = wordsFor({ events: [] }, { ...scope, today: false, filtered: true });

  /** What PI's gateway throws when no text came after a read told from its own result: the words ride on the error as a receipt. */
  const readWithoutText = (receipt: string, code: 'pi_failed' | 'pi_timeout' = 'pi_failed', answered = true) => new PiGatewayError(
    code, code === 'pi_timeout' ? 'took_too_long' : 'reply_not_written',
    { detail: code === 'pi_timeout' ? 'pi_timeout' : 'no_reply', receipt, ...(answered ? { answered } : {}) },
  );

  /** A PI turn that reports one tool call (or none), then ends by throwing, or by ending without text when `end` is undefined. */
  const piTurn = (ran: ConversationAgentInput[], end: { tool?: boolean; fail?: Error; hold?: boolean } = {}): PiVoiceAgent => ({
    async *stream(input, _instructions, signal) {
      ran.push(input);
      if (end.tool ?? true) input.onToolActivity?.({ id: 'gw-read', state: 'started' });
      if (end.hold) await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }));
      if (end.tool ?? true) input.onToolActivity?.({ id: 'gw-read', state: 'finished' });
      for (const chunk of [] as string[]) yield chunk;
      if (end.fail) throw end.fail;
    },
  });

  /**
   * PI's real gateway on a scripted provider. `recorded` leaves on the turn's grant what the tool door records for the calls the model
   * made, and the provider then ends the response with a progress note and no answer, or never ends it for a request `hang` names.
   */
  const gatewayThat = (
    recorded: (grant: PiTurnGrant, request: number) => void | Promise<void>,
    options: {
      hang?: (request: number) => boolean; closing?: string; finalOnly?: string;
      registry?: ReturnType<typeof createPiTurnRegistry>;
    } = {},
  ): PiVoiceAgent => {
    const registry = options.registry ?? createPiTurnRegistry();
    const activations = {
      situation: { context: async () => ({ text: '', view: {} }) },
      async begin(input: Parameters<PiActivationService['begin']>[0]) {
        const grant = registry.open({
          ownerObjectId: input.ownerObjectId, sessionId: input.sessionId, messageId: input.messageId, signal: input.signal,
          activation: {
            id: '00000000-0000-4000-8000-000000000001', type: input.type, source: input.source, slotKey: null,
            stateRevision: 0, stateHash: null, policyRevision: 'a'.repeat(64), staleSources: 0, disabledSources: [],
          },
        });
        return {
          grant, context: '',
          situation: {
            state: null, revision: 0, hash: null, policyRevision: 'a'.repeat(64), staleSources: [], missingSources: [],
            disabledSources: [], freshSources: [], asOf: null, updatedAt: null, lastActivation: null,
          },
        };
      },
      async failed() {},
    } as unknown as PiActivationService;
    const frame = (event: Record<string, unknown>) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;
    const streamHeaders = { headers: { 'content-type': 'text/event-stream' } };
    let conversations = 0;
    let requests = 0;
    const fetcher = (async (url: string, init: RequestInit) => {
      if (init.method === 'DELETE') return new Response(null, { status: 204 });
      if (url.includes('/conversations')) { conversations += 1; return Response.json({ id: `conv_${conversations}` }); }
      if (url.includes('/cancel')) return Response.json({ status: 'cancelled', output: [] });
      requests += 1;
      const body = JSON.parse(init.body as string) as { input: Array<{ content: string }> };
      await recorded(registry.resolve(/\[Turn (jt-[A-Za-z0-9_-]{22})/u.exec(body.input[0]!.content)![1]!)!, requests);
      if (options.hang?.(requests)) return new Response(new ReadableStream({ start() {} }), streamHeaders);
      const item = { type: 'mcp_call', id: 'mcp_1', name: 'call_tool', server_label: 'jarvis' };
      // The model may write its reply only as a closed message item after the call, with nothing streamed as text.
      const closing = options.closing === undefined ? [] : [
        frame({ type: 'response.output_item.done', item: { ...item, status: 'completed' } }),
        frame({
          type: 'response.output_item.done', output_index: 2,
          item: {
            type: 'message', id: 'msg_2', role: 'assistant', status: 'completed', phase: 'final_answer',
            content: [{ type: 'output_text', text: options.closing, annotations: [] }],
          },
        }),
      ];
      // Some providers send the reply text only in the completed response, after the progress note and the call.
      const completedOutput = options.finalOnly === undefined ? {} : {
        output: [
          { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', phase: 'commentary', content: [{ type: 'output_text', text: 'Checking.', annotations: [] }] },
          { ...item, status: 'completed' },
          { type: 'message', id: 'msg_2', role: 'assistant', status: 'completed', phase: 'final_answer', content: [{ type: 'output_text', text: options.finalOnly, annotations: [] }] },
        ],
      };
      return new Response(new ReadableStream({
        start(controller) {
          for (const text of [
            frame({ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'Checking.' }),
            frame({ type: 'response.output_item.added', item }),
            ...closing,
            frame({ type: 'response.completed', response: { status: 'completed', ...completedOutput, usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5 } } }),
          ]) controller.enqueue(new TextEncoder().encode(text));
          controller.close();
        },
      }), streamHeaders);
    }) as typeof fetch;
    const gateway = createPiGateway({
      projectEndpoint: 'https://acct.services.ai.azure.com/api/projects/proj', agentName: 'jarvis-pi', owner: '11111111-1111-4111-8111-111111111111',
      monthlyCapDkk: 1, timeZone: 'Europe/Copenhagen', store: createMemoryPiStore(() => new Date('2026-11-15T16:00:00Z')), registry, activations,
      fetcher, getToken: async () => 'token', context: async () => 'CONTEXT BLOCK', recordUsage: async () => {},
      now: () => new Date('2026-11-15T16:00:00Z'), streamRetryDelayMs: 0,
    });
    return { stream: (input, authorization, signal) => gateway.stream(input, authorization, signal) };
  };
  /** What the tool door records for a successful read that its tool can put into words, whatever the tool is called. */
  const readOf = (tool: string, answer: string) => (grant: PiTurnGrant) => {
    grant.results.push({ tool, outcome: 'ok' });
    grant.receipts.push({ confirmation: 'Looked it up.', action: false, answer });
  };

  const piTurnLogs = (logs: string[]) => logs.flatMap(chunk => chunk.split('\n').filter(Boolean))
    .map(line => JSON.parse(line) as Record<string, unknown>).filter(record => record.msg === 'voice.pi_turn');

  it.each([
    ['the agenda', agenda, /^You have 2 events today, Tuesday 10 March\. 14:00 to 14:30, Design Review\. All day, Team holiday\.$/u],
    ['a confirmed empty day', emptyDay, /^There is nothing in your calendar today, Tuesday 10 March\.$/u],
    ['an empty day that could not be read in full', unreadable, /couldn't read all of your calendars, so I can't say whether/u],
    ['events from a partly read calendar', incomplete, /Design Review.*may be incomplete/u],
    ['an empty search', noMatch, /matches that search/u],
  ])('hands %s to the Realtime model as an ordinary result, once, with nothing that names a recovery', async (_name, words, shape) => {
    const ran: ConversationAgentInput[] = [];
    const logs: string[] = [];
    const relay = await startRelay(storeFor('rd1'), piTurn(ran, { fail: readWithoutText(words) }), logs);
    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    await ask(relay, 'rd1');
    await until(() => outputOf(relay, 'rd1') !== undefined && creates(relay).length === 1, 'readout handed over');
    await settle(liveSockets);

    expect(words).toMatch(shape);
    // Exactly a normal success: no status, no turnCompleted and no recovery name on what the model sees.
    expect(outputOf(relay, 'rd1')).toEqual({ ok: true, outcome: 'ok', answer: words });
    expect(functionOutputs(relay.upstreamEvents).filter(o => o.callId === 'call_rd1')).toHaveLength(1);
    expect(creates(relay)).toHaveLength(1);
    expect(ran).toHaveLength(1);
    // The turn is still a failed one to the model's own health record: the log says so and stays content-free.
    expect(piTurnLogs(logs)).toMatchObject([{ outcome: 'failed', answeredFromResult: true }]);
    expect(logs.join('')).not.toMatch(/Design Review|nothing in your calendar|Tuesday|couldn't read|matches that search/u);
  });

  // The relay knows no tool: the gateway's own ledger decides, from whatever the door recorded for the call.
  it.each([
    ['a calendar read', 'calendar_today_agenda', 'What is on my agenda today?', agenda],
    ['a notes search', 'notes_search', 'What did I write about the budget?', 'You have 3 notes about the budget, the latest from Monday.'],
    ['a tool no code has ever seen', 'zz_unseen_tool_7', 'How is the thing doing?', 'The thing is at 42 percent and holding.'],
    ['a read asked and answered in Danish', 'notes_search', 'Hvad skrev jeg om budgettet?', 'Du har 3 noter om budgettet, den nyeste fra mandag.'],
  ])('delivers %s as an ordinary result through the real gateway, with the tool\'s own words', async (_name, tool, text, words) => {
    const logs: string[] = [];
    const relay = await startRelay(storeFor('rd5'), gatewayThat(readOf(tool, words)), logs);
    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    await ask(relay, 'rd5', text);
    await until(() => outputOf(relay, 'rd5') !== undefined && creates(relay).length === 1, 'readout handed over');

    expect(outputOf(relay, 'rd5')).toEqual({ ok: true, outcome: 'ok', answer: words });
    expect(creates(relay)).toHaveLength(1);
    expect(piTurnLogs(logs)).toMatchObject([{ outcome: 'failed', answeredFromResult: true }]);
    expect(logs.join('')).not.toContain(words);
  });

  // Whatever the tool, a result that is not the whole verified answer stays a failure and keeps its words as they are.
  it.each<[string, (grant: PiTurnGrant) => void, RegExp?]>([
    ['an unverified call beside the read', grant => { readOf('notes_search', 'You have 3 notes.')(grant); grant.remote.unverified += 1; }, /^You have 3 notes\./u],
    ['an action beside the read', grant => {
      readOf('notes_search', 'You have 3 notes.')(grant);
      grant.actions.count += 1;
      grant.receipts.push({ confirmation: 'Added event.', action: true });
    }],
    ['a read that failed beside it', grant => {
      readOf('zz_unseen_tool_7', 'The thing is at 42 percent.')(grant);
      grant.receipts.push({ confirmation: 'Could not look that up.', action: false, failed: true });
    }],
    ['a search that only found something', grant => {
      grant.results.push({ tool: 'zz_unseen_tool_7', outcome: 'ok' });
      grant.receipts.push({ confirmation: 'Found 5 notes.', action: false });
    }],
    ['a read that did not work', grant => {
      grant.results.push({ tool: 'zz_unseen_tool_7', outcome: 'error' });
      grant.receipts.push({ confirmation: 'Could not look that up.', action: false, failed: true });
    }],
  ])('keeps %s a failure through the real gateway', async (_name, record, begins) => {
    const relay = await startRelay(storeFor('rd6'), gatewayThat(record));
    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    await ask(relay, 'rd6');
    await until(() => outputOf(relay, 'rd6') !== undefined, 'failure handed over');

    const output = outputOf(relay, 'rd6') as { ok: boolean; outcome: string; answer: unknown };
    expect(output).toMatchObject({ ok: false, outcome: 'failed' });
    expect(output.answer).toEqual(expect.any(String));
    expect(output.answer).not.toBe('');
    if (begins) expect(output.answer).toMatch(begins);
    expect(Object.keys(output).sort()).toEqual(['answer', 'ok', 'outcome']);
  });

  // The relay adds nothing: what the turn says is what the model is handed, in the owner's language, without retry advice of its own.
  it.each([
    ['a brief failure', readWithoutText("That didn't work.", 'pi_failed', false), "That didn't work."],
    ['a brief failure in Danish', readWithoutText('Det virkede ikke.', 'pi_failed', false), 'Det virkede ikke.'],
    ['an action that may or may not have gone through', readWithoutText("I couldn't confirm whether that went through.", 'pi_failed', false), "I couldn't confirm whether that went through."],
    ['an uncertain action that timed out', readWithoutText('Jeg kunne ikke bekræfte, om det lykkedes.', 'pi_timeout', false), 'Jeg kunne ikke bekræfte, om det lykkedes.'],
  ])('hands %s over exactly as it was said, as a failure', async (_name, error, words) => {
    const relay = await startRelay(storeFor('rd7'), piTurn([], { fail: error }));
    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    await ask(relay, 'rd7');
    await until(() => outputOf(relay, 'rd7') !== undefined, 'failure handed over');

    expect(outputOf(relay, 'rd7')).toEqual({ ok: false, outcome: error.code === 'pi_timeout' ? 'timeout' : 'failed', answer: words });
  });

  it.each([
    ['a gateway failure without a verified read', new PiGatewayError('pi_failed', 'reply_not_written', { detail: 'no_reply' }), true],
    ['an ordinary error', new Error('provider exploded'), true],
    ['a stream that ended empty after a tool ran', undefined, true],
    ['a stream that ended empty with no tool started', undefined, false],
  ] as const)('still hands %s over as a failure, never as a result', async (_name, error, tool) => {
    const relay = await startRelay(storeFor('rd2'), piTurn([], { tool, ...(error ? { fail: error } : {}) }));
    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    await ask(relay, 'rd2');
    await until(() => outputOf(relay, 'rd2') !== undefined, 'failure handed over');

    expect(outputOf(relay, 'rd2')).toMatchObject({ ok: false, outcome: 'failed', answer: expect.stringMatching(/\S/u) });
    expect(JSON.stringify(outputOf(relay, 'rd2'))).not.toMatch(/Design Review|nothing in your calendar/iu);
  });

  it('keeps a read a failure when the words that would tell it are blank', async () => {
    const relay = await startRelay(storeFor('rd2b'), piTurn([], { fail: readWithoutText('   ') }));
    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    await ask(relay, 'rd2b');
    await until(() => outputOf(relay, 'rd2b') !== undefined, 'failure handed over');

    expect(outputOf(relay, 'rd2b')).toMatchObject({ ok: false, outcome: 'failed' });
  });

  // Only release the Voice deadline at the boundary under test. The gateway and HTTP requests keep their own clocks.
  const controlVoiceDeadline = () => {
    const deadline = new AbortController();
    const realTimeout = AbortSignal.timeout;
    const timer = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms =>
      ms === PI_VOICE_TURN_DEADLINE_MS ? deadline.signal : realTimeout(ms));
    onTestFinished(() => timer.mockRestore());
    return () => {
      const expired = realTimeout(0);
      expired.addEventListener('abort', () => deadline.abort(expired.reason), { once: true });
    };
  };

  it('says the verified words as an ordinary result when the turn timed out after the read, and still reports a timeout in its log', async () => {
    const logs: string[] = [];
    const expire = controlVoiceDeadline();
    let recorded = false;
    const relay = await startRelay(storeFor('rd3'), gatewayThat(readOf('zz_unseen_tool_7', 'The thing is at 42 percent and holding.'), {
      hang: () => { recorded = true; return true; },
    }), logs);
    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    await ask(relay, 'rd3');
    await until(() => recorded, 'read recorded');
    expire();
    await until(() => outputOf(relay, 'rd3') !== undefined, 'timeout handed over');

    expect(outputOf(relay, 'rd3')).toEqual({ ok: true, outcome: 'ok', answer: 'The thing is at 42 percent and holding.' });
    expect(piTurnLogs(logs)).toMatchObject([{ outcome: 'timeout', answeredFromResult: true }]);
  });

  it('records the turn the model failed to finish as a failure in the health record while the speaker is handed the result', async () => {
    const words = 'The thing is at 42 percent and holding.';
    const relay = await startRelay(storeFor('rd8'), gatewayThat(readOf('zz_unseen_tool_7', words)));
    const evidence = vi.spyOn(relay.app.systemStatusReader, 'recordEvidence');
    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    await ask(relay, 'rd8');
    await until(() => outputOf(relay, 'rd8') !== undefined && creates(relay).length === 1, 'readout handed over');

    expect(outputOf(relay, 'rd8')).toEqual({ ok: true, outcome: 'ok', answer: words });
    const recorded = evidence.mock.calls.filter(([id]) => id === 'foundry.voice').map(([, result]) => result);
    expect(recorded[0]).toMatchObject({ status: 'down', details: { evidence: 'pi-tool-turn', outcome: 'failed' } });
    expect(JSON.stringify(recorded)).not.toContain(words);
  });

  // Nothing is scripted but the model: PI's real tool door runs a real tool through the real dispatcher and records what the call can
  // say, the real gateway builds the recovery from that record, and the relay hands Realtime what came out.
  describe('through the real tool door', () => {
    const gaugeTool = (name: string, execution: 'read' | 'action', execute: JarvisTool['execute'], readout?: JarvisTool['readout']): JarvisTool => ({
      name, description: `Probe ${name}. Keyword: gauge.`, inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      execution: { defaultEffect: execution }, ...(readout ? { readout } : {}), execute,
    });
    const gauges = [
      gaugeTool('zz_gauge_read', 'read', async () => ({ percent: 42 }), (result, _input, language) =>
        `${language === 'da' ? 'Måleren står på' : 'The gauge is at'} ${(result as { percent: number }).percent} ${language === 'da' ? 'procent' : 'percent'}.`),
      gaugeTool('zz_gauge_broken', 'read', async () => { throw new ToolFailure('The gauge did not answer.'); }),
      gaugeTool('zz_gauge_set', 'action', async () => {
        throw new ToolFailure('The gauge did not answer, so it may or may not have gone through.', { outcomeUnknown: true });
      }),
    ];
    const english = 'How is the gauge doing?';
    const danish = 'Hvordan går det med måleren?';

    /**
     * One voice turn whose model calls `calls` through the door and then ends without an answer, or with `closing` as the reply it
     * wrote only as a closed message item, or with `finalOnly` as the reply that only the completed response carries. `maps` is the
     * Apple Maps Server API the real `apple_maps` handler talks to.
     */
    const turnThatCalls = async (
      calls: Array<string | { name: string; arguments: Record<string, unknown> }>,
      text: string,
      options: { closing?: string; finalOnly?: string; maps?: AppleMapsServer } = {},
    ) => {
      const registry = createPiTurnRegistry();
      const piAuth = createPiAuth(config.auth.tenantId, 'E'.repeat(43));
      const logs: string[] = [];
      const doorOutcomes: Array<[string, unknown]> = [];
      const started: { app?: Awaited<ReturnType<typeof startRelay>>['app'] } = {};
      let seq = 0;
      const store = {
        ...storeFor('rd11'),
        addMessage: async (input: { sessionId: string; role: string; text: string; model: string | null }) => {
          seq += 1;
          return { id: String(7_830_000 + seq), sessionId: input.sessionId, role: input.role, text: input.text, model: input.model, at: new Date() } as ConversationMessage;
        },
      } as unknown as ConversationStore;
      const relay = await startRelay(store, gatewayThat(async grant => {
        for (const entry of calls) {
          const { name, arguments: args } = typeof entry === 'string' ? { name: entry, arguments: {} } : entry;
          grant.discovered.add(name);
          const response = await started.app!.inject({
            method: 'POST', url: '/pi/mcp', remoteAddress: '10.0.0.9',
            headers: {
              'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18',
              authorization: `Bearer jp.${'E'.repeat(43)}`,
            },
            payload: { jsonrpc: '2.0', id: doorOutcomes.length + 1, method: 'tools/call', params: { name: 'call_tool', arguments: { turn: grant.turn, name, arguments: args } } },
          });
          const body = response.body.includes('data:') ? response.body.split('\n').find(line => line.startsWith('data:'))!.slice(5) : response.body;
          const reply = JSON.parse((JSON.parse(body) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as { outcome: unknown };
          doorOutcomes.push([name, reply.outcome]);
        }
      }, {
        registry,
        ...(options.closing === undefined ? {} : { closing: options.closing }),
        ...(options.finalOnly === undefined ? {} : { finalOnly: options.finalOnly }),
      }), logs, {
        piAuth,
        ...(options.maps ? { appleMapsServer: options.maps } : {}),
        modules: [
          coreModule,
          { id: 'gauge', tools: gauges, registerRoutes: async () => {} },
          { id: 'pi', tools: [], registerRoutes: createPiRoutes({ gateway: { stream: async function* () {}, status: async () => ({ enabled: true }) } as never, registry, auth: piAuth, monthlyCapDkk: 250, bridges: [] }) },
        ],
        toolCallStore: { record: async () => undefined } as unknown as ToolCallStore,
        reflexClassifier: { classify: async () => null },
      });
      started.app = relay.app;
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      await ask(relay, 'rd11', text);
      await until(() => outputOf(relay, 'rd11') !== undefined, 'turn handed over');
      await settle(liveSockets);
      return { relay, logs, doorOutcomes, output: outputOf(relay, 'rd11'), turnLog: piTurnLogs(logs) };
    };

    it.each([
      ['English', english, 'The gauge is at 42 percent.'],
      ['Danish', danish, 'Måleren står på 42 procent.'],
    ])('tells a verified read of a tool no code has seen as an ordinary result, once, in the owner\'s words (%s)', async (_language, text, words) => {
      const { relay, logs, doorOutcomes, output, turnLog } = await turnThatCalls(['zz_gauge_read'], text);

      expect(doorOutcomes).toEqual([['zz_gauge_read', 'ok']]);
      expect(output).toEqual({ ok: true, outcome: 'ok', answer: words });
      expect(creates(relay)).toHaveLength(1);
      expect(turnLog).toMatchObject([{ outcome: 'failed', answeredFromResult: true }]);
      expect(logs.join('')).not.toContain(words);
    });

    // The registered `apple_maps` handler, not a probe: it runs through the same door against a stubbed Apple Maps Server API, so its
    // own readout is what the owner hears, and nothing leaves the process.
    describe('for the registered apple_maps tool', () => {
      const lookup = { query: 'Central Station', origin: 'Home Street 1', mode: 'walking' };
      const mapsUrl = 'https://maps.apple.com/?saddr=Home+Street+1&daddr=Central+Station&dirflg=w';
      // Voice hears the words alone; the link that opens the route is for Chat.
      const readout = 'Apple Maps found a route: 11 min on foot, 900 m.';
      const server = () => {
        const route = vi.fn(async () => ({
          mapsUrl,
          route: {
            from: { name: 'Home Street 1' }, to: { name: 'Central Station' }, mode: 'walking' as const,
            distanceMeters: 900, durationSeconds: 660,
          },
        }));
        const search = vi.fn(async () => []);
        return { route, search, maps: { route, search } as AppleMapsServer };
      };

      it('tells the verified route as an ordinary result when the model wrote nothing, and runs the lookup once', async () => {
        const { route, maps } = server();
        const { relay, logs, doorOutcomes, output, turnLog } = await turnThatCalls([{ name: 'apple_maps', arguments: lookup }], 'How long to walk to Central Station?', { maps });

        expect(doorOutcomes).toEqual([['apple_maps', 'ok']]);
        expect(route).toHaveBeenCalledTimes(1);
        expect(output).toEqual({ ok: true, outcome: 'ok', answer: readout });
        expect(functionOutputs(relay.upstreamEvents).filter(o => o.callId === 'call_rd11')).toHaveLength(1);
        expect(creates(relay)).toHaveLength(1);
        expect(turnLog).toMatchObject([{ outcome: 'failed', answeredFromResult: true }]);
        expect(logs.join('')).not.toMatch(/Central Station|maps\.apple\.com/u);
      });

      it('hands over the model\'s own reply, written only as a closed message item, and not the readout, with the lookup run once', async () => {
        const { route, maps } = server();
        const reply = 'It is an 11 minute walk, about 900 metres.';
        const { relay, logs, doorOutcomes, output, turnLog } = await turnThatCalls(
          [{ name: 'apple_maps', arguments: lookup }], 'How long to walk to Central Station?', { maps, closing: reply },
        );

        expect(doorOutcomes).toEqual([['apple_maps', 'ok']]);
        expect(route).toHaveBeenCalledTimes(1);
        expect(output).toEqual({ ok: true, outcome: 'ok', answer: reply });
        expect(creates(relay)).toHaveLength(1);
        expect(turnLog).toMatchObject([{ outcome: 'ok' }]);
        expect(turnLog[0]).not.toHaveProperty('answeredFromResult');
        expect(logs.join('')).not.toContain(reply);
      });

      it('hands over the model\'s own reply when the provider sends its text only at the end, once, and not the readout', async () => {
        const { route, maps } = server();
        const reply = 'It is an 11 minute walk, about 900 metres.';
        const { relay, logs, doorOutcomes, output, turnLog } = await turnThatCalls(
          [{ name: 'apple_maps', arguments: lookup }], 'How long to walk to Central Station?', { maps, finalOnly: reply },
        );

        expect(doorOutcomes).toEqual([['apple_maps', 'ok']]);
        expect(route).toHaveBeenCalledTimes(1);
        expect(output).toEqual({ ok: true, outcome: 'ok', answer: reply });
        expect(functionOutputs(relay.upstreamEvents).filter(o => o.callId === 'call_rd11')).toHaveLength(1);
        expect(creates(relay)).toHaveLength(1);
        expect(turnLog).toMatchObject([{ outcome: 'ok' }]);
        expect(turnLog[0]).not.toHaveProperty('answeredFromResult');
        expect(logs.join('')).not.toContain(reply);
      });
    });

    // Every other ending is a failure with its own words: nothing here may be told as the answer to the read.
    it.each<[string, string[], string, Record<string, unknown>]>([
      ['a read that failed', ['zz_gauge_broken'], english, { ok: false, outcome: 'failed', answer: "That didn't work." }],
      ['a read that failed, in Danish', ['zz_gauge_broken'], danish, { ok: false, outcome: 'failed', answer: 'Det virkede ikke.' }],
      ['a write that may or may not have gone through', ['zz_gauge_set'], english,
        { ok: false, outcome: 'failed', answer: "I couldn't confirm whether that went through." }],
      ['a verified read beside a read that failed', ['zz_gauge_read', 'zz_gauge_broken'], english,
        { ok: false, outcome: 'failed', answer: "The gauge is at 42 percent. That didn't work." }],
      ['a verified read beside a write that may or may not have gone through', ['zz_gauge_read', 'zz_gauge_set'], english,
        { ok: false, outcome: 'failed', answer: "The gauge is at 42 percent. I couldn't confirm whether that went through." }],
    ])('hands %s over as a failure, never as an answered read', async (_name, calls, text, expected) => {
      const { doorOutcomes, output, turnLog } = await turnThatCalls(calls, text);

      expect(doorOutcomes.map(([tool]) => tool)).toEqual(calls);
      expect(output).toEqual(expected);
      expect(turnLog).toHaveLength(1);
      expect(turnLog[0]!.answeredFromResult).not.toBe(true);
    });
  });

  it('refuses a repeated call for a read already told from its result and never runs it or tells it twice', async () => {
    holdCreates = true;
    const ran: ConversationAgentInput[] = [];
    const relay = await startRelay(storeFor('rd9'), piTurn(ran, { fail: readWithoutText(agenda) }));
    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    await ask(relay, 'rd9');
    await until(() => outputOf(relay, 'rd9') !== undefined && creates(relay).length === 1, 'readout handed over');

    // The resumed response is bound to the same spoken turn, so a new call ID in it must not run the read again.
    relay.sendUpstream({ type: 'response.created', response: { id: 'resp_rd9_resume' } });
    relay.sendUpstream(completedToolResponse('call_rd9_again', VOICE_TOOL_ASK_JARVIS, { request: 'What is on my agenda today?' }, 'resp_rd9_resume'));
    await until(() => outputOf(relay, 'rd9_again') !== undefined, 'repeat refused');

    expect(outputOf(relay, 'rd9_again')).toMatchObject({ ok: false, status: 'already_executed', doNotRetry: true });
    expect(outputOf(relay, 'rd9_again')).not.toHaveProperty('answer');
    expect(ran).toHaveLength(1);
    expect(JSON.stringify(functionOutputs(relay.upstreamEvents)).split(agenda).length - 1).toBe(1);
  });

  // The turn did not finish, so a staged draft save may or may not have been stored: the read's words cannot hide that.
  it('keeps a verified read a failure when it ends a draft save that may or may not be stored, and refuses a second save', async () => {
    const ran: ConversationAgentInput[] = [];
    const relay = await startRelay(storeFor('rd10'), piTurn(ran, { fail: readWithoutText(agenda) }));
    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    await stageDraft(relay, 'rd10');

    await ask(relay, 'rd10a', 'save that');
    await until(() => outputOf(relay, 'rd10a') !== undefined && creates(relay).length === 1, 'save settled');
    expect(outputOf(relay, 'rd10a')).toMatchObject({
      ok: false, outcome: 'failed', answer: agenda, draftCommitOutcome: 'uncertain', uncertainEffect: true, doNotRetry: true,
    });

    await ask(relay, 'rd10b', 'save that');
    await until(() => outputOf(relay, 'rd10b') !== undefined, 'second save refused');
    expect(outputOf(relay, 'rd10b')).toMatchObject({ ok: false, outcome: 'duplicate_write_blocked', doNotRetry: true });
    expect(ran).toHaveLength(1);
  });

  // The gateway never calls a turn that ran a write answered; the relay still never hands such a turn over as a plain result.
  it('keeps a verified read a failure when the same turn reported a write receipt', async () => {
    const agent: PiVoiceAgent = {
      async *stream(input) {
        input.onWriteReceipts?.([{ tool: 'zz_gauge_set', effect: 'action', outcome: 'ok', changed: true }]);
        for (const chunk of [] as string[]) yield chunk;
        throw readWithoutText(agenda);
      },
    };
    const relay = await startRelay(storeFor('rd12'), agent);
    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    const frameOf = (type: string) => relay.received.find(frame => frame.type === type);
    const commands = ['navigate', 'back', 'select_item', 'open_item', 'fill_draft', 'undo_draft'];
    const deviceInstanceId = 'ios-rd12';
    relay.browser.send(JSON.stringify({
      type: 'jarvis.ui_navigation.capability',
      capability: {
        version: 1, platform: 'ios', deviceInstanceId, supportedRoutes: ['home', 'agenda', 'reminders'],
        supportedCommands: commands, supportedEditableFields: ['priority_text'],
      },
    }));
    await until(() => frameOf('jarvis.ui_navigation.ready') !== undefined, 'ui navigation ready');
    const { sessionId } = frameOf('jarvis.ui_navigation.ready') as { sessionId: string };
    relay.browser.send(JSON.stringify({
      type: 'jarvis.ui_navigation.context',
      context: {
        version: 1, sessionId, deviceInstanceId, sequence: 1, activeRoute: 'home', allowedCommands: commands,
        rowRefs: [], editableFields: [], capturedAt: new Date().toISOString(),
      },
    }));
    await until(() => frameOf('jarvis.ui_navigation.context.ack') !== undefined, 'context ack');

    await ask(relay, 'rd12');
    await until(() => outputOf(relay, 'rd12') !== undefined, 'failure handed over');
    expect(outputOf(relay, 'rd12')).toMatchObject({ ok: false, outcome: 'failed', answer: agenda });
  });

  it('keeps a read that was still running when Dan spoke again until it is named, tells nothing of it, and gives the next turn its own answer', async () => {
    let firstRead = false;
    const work = workHost();
    const relay = await startRelay(storeFor('rd4'), gatewayThat(
      (grant, request) => {
        if (request === 1) firstRead = true;
        readOf('zz_unseen_tool_7', request === 1 ? 'The thing is at 42 percent.' : 'The thing is done.')(grant);
      },
      { hang: request => request === 1 },
    ), undefined, { workControl: work.host });
    relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
    await ask(relay, 'rd4a');
    // The first read is recorded and its answer is held by the model; Dan speaks before it ends.
    await until(() => firstRead, 'first read running');

    relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_rd4b' });
    await settle(liveSockets);
    expect(outputOf(relay, 'rd4a')).toBeUndefined();
    expect(creates(relay)).toHaveLength(0);

    await relay.commitTurn('item_rd4b');
    relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'And what about now?' });
    relay.sendUpstream(completedToolResponse('call_rd4b', VOICE_TOOL_ASK_JARVIS, { request: 'And what about now?' }));
    await settle(liveSockets);

    // Naming the first read ends it without an answer; the newer turn then gets its own.
    expect(work.controls.get('rd4')?.stopWork({ callId: 'call_rd4a' })).toBe(1);
    await until(() => outputOf(relay, 'rd4a') !== undefined && outputOf(relay, 'rd4b') !== undefined && creates(relay).length === 1, 'second answer');
    expect(outputOf(relay, 'rd4a')).toMatchObject({ ok: false, status: 'interrupted_after_dispatch' });
    expect(outputOf(relay, 'rd4a')).not.toHaveProperty('answer');
    expect(outputOf(relay, 'rd4b')).toEqual({ ok: true, outcome: 'ok', answer: 'The thing is done.' });
    expect(JSON.stringify(relay.upstreamEvents)).not.toContain('42 percent');
  });

  /**
   * Nothing is injected here. The tool door records the receipts for a real call to a tool no relay or gateway code knows, the real
   * gateway turns them into the turn's words, and the relay hands the speaker the result. The door is mounted on the relay's own app.
   */
  describe('from real tool calls through the tool door', () => {
    const doorSecret = 'B'.repeat(43);
    let opened = 2;
    beforeEach(() => { opened = 2; });
    const readTool = (name: string, result: () => unknown, readout?: JarvisTool['readout']): JarvisTool => ({
      name, description: `Read probe ${name}.`, inputSchema: { type: 'object' }, execution: { defaultEffect: 'read' },
      execute: async () => result(), ...(readout ? { readout } : {}),
    });
    const tools: Record<string, JarvisTool> = {
      notes_open_count: readTool('notes_open_count', () => ({ open: (opened += 1) }), (result, _input, language) => {
        const { open } = result as { open: number };
        return language === 'da' ? `Du har ${open} åbne noter.` : `You have ${open} open notes.`;
      }),
      notes_partial_count: readTool('notes_partial_count', () => ({ open: 2, partial: true }),
        () => 'You have 2 open notes, but one notebook could not be read, so there may be more.'),
      todo_overdue_count: readTool('todo_overdue_count', () => ({ overdue: 4 }), result => `${(result as { overdue: number }).overdue} tasks are overdue.`),
      notes_plain_read: readTool('notes_plain_read', () => ({ items: [1, 2] })),
      notes_down: { ...readTool('notes_down', () => ({})), execute: async () => { throw new ToolFailure('The notes service is unavailable.'); } },
      notes_save: {
        name: 'notes_save', description: 'Write probe.', inputSchema: { type: 'object' }, execution: { defaultEffect: 'action' },
        execute: async () => { throw new ToolFailure('The save may have gone through.', { outcomeUnknown: true }); },
      },
    };

    /** The real door on the relay's own app and the real gateway on a scripted provider; `run` makes the calls the model would make. */
    const start = async (
      run: (call: (name: string) => Promise<void>, request: number) => Promise<void>,
      options: { hang?: (request: number) => boolean } = {}, logs?: string[], work?: ReturnType<typeof workHost>,
    ) => {
      const registry = createPiTurnRegistry();
      const auth = createPiAuth(config.auth.tenantId, doorSecret);
      const texts: string[] = [];
      let current: PiTurnGrant | undefined;
      const hosted: { app?: Awaited<ReturnType<typeof startRelay>>['app'] } = {};
      let sent = 0;
      const callFor = (grant: PiTurnGrant) => async (name: string) => {
        current = grant;
        grant.discovered.add(name);
        sent += 1;
        const response = await hosted.app!.inject({
          method: 'POST', url: '/pi/mcp', remoteAddress: '10.0.0.9',
          headers: {
            'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18',
            authorization: `${['Bear', 'er'].join('')} jp.${doorSecret}`,
          },
          payload: {
            jsonrpc: '2.0', id: sent, method: 'tools/call',
            params: { name: 'call_tool', arguments: { turn: grant.turn, name, arguments: {} }, _meta: { tool_call_id: `door-${sent}` } },
          },
        });
        texts.push(response.body);
      };
      // The door only accepts a numeric stored message id for the turn.
      let seq = 0;
      const store = {
        ...storeFor('791'),
        addMessage: async (input: { sessionId: string; role: string; text: string; model: string | null }) => {
          seq += 1;
          return { id: String(7_910_000 + seq), sessionId: input.sessionId, role: input.role, text: input.text, model: input.model, at: new Date() } as ConversationMessage;
        },
      } as unknown as ConversationStore;
      const relay = await startRelay(store, gatewayThat((grant, request) => run(callFor(grant), request), { ...options, registry }), logs, {
        piAuth: auth,
        ...(work ? { workControl: work.host } : {}),
        toolCallStore: { record: async () => {} } as unknown as ToolCallStore,
        modules: [
          coreModule,
          { id: 'door-probes', tools: Object.values(tools), registerRoutes: async () => {} },
          {
            id: 'pi', tools: [],
            registerRoutes: createPiRoutes({ gateway: { stream: async function* () {}, status: async () => ({ enabled: true }) } as never, registry, auth, monthlyCapDkk: 250 }),
          },
        ],
      });
      hosted.app = relay.app;
      relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
      return { relay, texts, receipts: () => current?.receipts };
    };

    it.each([
      ['a notes count', ['notes_open_count'], 'You have 3 open notes.'],
      ['a read that says it could not read everything', ['notes_partial_count'], 'You have 2 open notes, but one notebook could not be read, so there may be more.'],
      ['two reads from two tools', ['notes_open_count', 'todo_overdue_count'], 'You have 3 open notes. 4 tasks are overdue.'],
    ])('hands %s to the speaker as a result, once, and keeps the words out of the log and the model\'s tool result', async (_name, calls, words) => {
      const logs: string[] = [];
      const { relay, texts } = await start(async call => { for (const name of calls) await call(name); }, {}, logs);
      await ask(relay, 'dr1', 'How many notes are open?');
      await until(() => outputOf(relay, 'dr1') !== undefined && creates(relay).length === 1, 'result handed over');

      expect(outputOf(relay, 'dr1')).toEqual({ ok: true, outcome: 'ok', answer: words });
      expect(functionOutputs(relay.upstreamEvents).filter(o => o.callId === 'call_dr1')).toHaveLength(1);
      expect(piTurnLogs(logs)).toMatchObject([{ outcome: 'failed', answeredFromResult: true }]);
      expect(logs.join('') + texts.join('')).not.toMatch(/open notes|tasks are overdue/u);
    });

    it('tells a verified read in the language Dan asked in', async () => {
      const { relay } = await start(async call => call('notes_open_count'));
      await ask(relay, 'dr2', 'Hvor mange åbne noter har jeg?');
      await until(() => outputOf(relay, 'dr2') !== undefined, 'result handed over');

      expect(outputOf(relay, 'dr2')).toEqual({ ok: true, outcome: 'ok', answer: 'Du har 3 åbne noter.' });
    });

    // The defaults of the shared recovery: no tool declares anything for these, and none of them may sound like a finished answer.
    // A successful read whose tool declares no readout (73 of the 90 reads) is told as a reply that was not written, never as a failed lookup,
    // and still goes out as a failure for the speaker; widening readouts moves a tool out of that row.
    it.each([
      ['a read that failed', ['notes_down'], /^That didn't work\.$/u],
      ['a read whose tool has no words of its own', ['notes_plain_read'], /^I couldn't finish writing the reply\.$/u],
      ['a write that may or may not have gone through', ['notes_save'], /couldn't confirm whether that went through/u],
      ['a verified read beside a write that may not have gone through', ['notes_open_count', 'notes_save'], /You have 3 open notes\..*couldn't confirm whether that went through/u],
      ['a verified read beside a read that failed', ['notes_open_count', 'notes_down'], /You have 3 open notes\..*That didn't work\./u],
      ['a verified read beside a read with no words', ['notes_open_count', 'notes_plain_read'], /You have 3 open notes\..*finish writing the reply/u],
    ])('keeps %s a failure for the speaker, with every outcome in its words', async (_name, calls, words) => {
      const logs: string[] = [];
      const { relay } = await start(async call => { for (const name of calls) await call(name); }, {}, logs);
      await ask(relay, 'dr3', 'How many notes are open?');
      await until(() => outputOf(relay, 'dr3') !== undefined, 'failure handed over');

      const output = outputOf(relay, 'dr3') as { ok: boolean; outcome: string; answer: string };
      expect(output).toMatchObject({ ok: false, outcome: 'failed' });
      expect(output.answer).toMatch(words);
      expect(Object.keys(output).sort()).toEqual(['answer', 'ok', 'outcome']);
      expect(piTurnLogs(logs)).toMatchObject([{ outcome: 'failed' }]);
      expect(piTurnLogs(logs)[0]).not.toHaveProperty('answeredFromResult', true);
    });

    it('delivers the verified words when the turn timed out after the read', async () => {
      const expire = controlVoiceDeadline();
      const logs: string[] = [];
      const told = await start(async call => call('notes_open_count'), { hang: () => true }, logs);
      await ask(told.relay, 'dr4', 'How many notes are open?');
      await until(() => told.texts.length === 1, 'read returned through MCP');
      expect(told.receipts()).toMatchObject([{ action: false, answer: 'You have 3 open notes.' }]);
      expire();
      await until(() => outputOf(told.relay, 'dr4') !== undefined, 'timeout handed over');
      expect(outputOf(told.relay, 'dr4')).toEqual({ ok: true, outcome: 'ok', answer: 'You have 3 open notes.' });
      expect(piTurnLogs(logs)).toMatchObject([{ outcome: 'timeout', answeredFromResult: true }]);
      expect(functionOutputs(told.relay.upstreamEvents)).toHaveLength(1);
    });

    it('keeps an uncertain write unconfirmed when the turn timed out after the write', async () => {
      const expire = controlVoiceDeadline();
      const logs: string[] = [];
      const unsure = await start(async call => call('notes_save'), { hang: () => true }, logs);
      await ask(unsure.relay, 'dr5', 'Save the note.');
      await until(() => unsure.texts.length === 1, 'uncertain save returned through MCP');
      expect(unsure.texts[0]).toContain('outcomeUnknown');
      expect(unsure.receipts()).toMatchObject([{ action: true, unresolved: expect.anything() }]);
      expire();
      await until(() => outputOf(unsure.relay, 'dr5') !== undefined, 'timeout handed over');
      expect(outputOf(unsure.relay, 'dr5')).toMatchObject({ ok: false, outcome: 'timeout', answer: expect.stringMatching(/couldn't confirm whether that went through/u) });
      expect(piTurnLogs(logs)).toMatchObject([{ outcome: 'timeout' }]);
      expect(piTurnLogs(logs)[0]).not.toHaveProperty('answeredFromResult', true);
      expect(functionOutputs(unsure.relay.upstreamEvents)).toHaveLength(1);
    });

    it('never promotes a read that returned after the turn timed out to a verified answer', async () => {
      const expire = controlVoiceDeadline();
      const logs: string[] = [];
      const release = Promise.withResolvers<void>();
      const read = vi.spyOn(tools.notes_open_count!, 'execute').mockImplementationOnce(async () => {
        expire();
        await release.promise;
        return { open: 3 };
      });
      onTestFinished(() => read.mockRestore());
      const { relay, texts, receipts } = await start(async call => call('notes_open_count'), { hang: () => true }, logs);
      await ask(relay, 'late', 'How many notes are open?');
      try {
        await until(() => outputOf(relay, 'late') !== undefined, 'timeout before read returned');
        expect(texts).toEqual([]);
        expect(receipts()).toEqual([]);
      } finally {
        release.resolve();
      }
      await until(() => texts.length === 1, 'late MCP response drained');
      await settle(liveSockets);
      expect(receipts()).toMatchObject([{ action: false, answer: 'You have 3 open notes.' }]);
      expect(outputOf(relay, 'late')).toMatchObject({ ok: false, outcome: 'timeout' });
      expect(functionOutputs(relay.upstreamEvents)).toHaveLength(1);
      expect(JSON.stringify(relay.upstreamEvents)).not.toContain('3 open notes');
      expect(piTurnLogs(logs)[0]).not.toHaveProperty('answeredFromResult', true);
      expect(read).toHaveBeenCalledTimes(1);
    });

    it('gives Dan\'s next question its own answer when he spoke while an earlier read was still running', async () => {
      let firstRead = false;
      const work = workHost();
      const { relay } = await start(async (call, request) => {
        if (request === 1) firstRead = true;
        await call('notes_open_count');
      }, { hang: request => request === 1 }, undefined, work);
      await ask(relay, 'dr6a', 'How many notes are open?');
      await until(() => firstRead, 'first read running');
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_dr6b' });
      await settle(liveSockets);
      // Speaking over Jarvis does not end the read; only naming it does.
      expect(outputOf(relay, 'dr6a')).toBeUndefined();

      await relay.commitTurn('item_dr6b');
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'And now?' });
      relay.sendUpstream(completedToolResponse('call_dr6b', VOICE_TOOL_ASK_JARVIS, { request: 'And now?' }));
      await settle(liveSockets);
      expect(work.controls.get('791')?.stopWork({ callId: 'call_dr6a' })).toBe(1);
      await until(() => outputOf(relay, 'dr6a') !== undefined && outputOf(relay, 'dr6b') !== undefined && creates(relay).length === 1, 'second answer');
      expect(outputOf(relay, 'dr6a')).toMatchObject({ ok: false, status: 'interrupted_after_dispatch' });
      expect(outputOf(relay, 'dr6a')).not.toHaveProperty('answer');
      expect(outputOf(relay, 'dr6b')).toEqual({ ok: true, outcome: 'ok', answer: 'You have 4 open notes.' });
      expect(JSON.stringify(relay.upstreamEvents)).not.toContain('3 open notes');
    });
  });
});

// Dan cuts Jarvis off while an unrelated lookup or draft save is still working. The audio stops; the work does not, and its result
// is neither lost nor allowed to take over a newer turn. Only a named stop, a revoked grant or the call ending ends the work.
describe('work that keeps running when Dan interrupts the audio', () => {
  type Relay = Awaited<ReturnType<typeof startRelay>>;
  const windowsHeaders = { 'x-jarvis-voice-scope': 'windows' };
  beforeEach(() => { holdCreates = true; });
  afterEach(() => { holdCreates = false; });

  /**
   * PI turns that can run side by side. Each ends with `answers[text]` when `finish(text)` opens it, or without an answer when the
   * relay stops it. `effects` runs just before the answer, as a write receipt would arrive.
   */
  const lookups = (answers: Record<string, string>, effects: Record<string, (input: ConversationAgentInput) => void | Promise<void>> = {}) => {
    const opens = new Map<string, () => void>();
    const signals = new Map<string, AbortSignal>();
    const ran: string[] = [];
    const agent: PiVoiceAgent = {
      async *stream(input, _instructions, signal) {
        ran.push(input.text);
        signals.set(input.text, signal!);
        await new Promise<void>((resolve, reject) => {
          opens.set(input.text, resolve);
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
        await effects[input.text]?.(input);
        yield answers[input.text]!;
      },
    };
    return { agent, ran, finish: (text: string) => opens.get(text)!(), aborted: (text: string) => signals.get(text)?.aborted };
  };
  const micOn = (relay: Relay) => relay.browser.send(JSON.stringify({ type: 'jarvis.microphone.active' }));
  /** Dan speaks over Jarvis: his words are committed and transcribed like any spoken turn. */
  const speaks = async (relay: Relay, itemId: string, transcript: string) => {
    relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: itemId });
    await relay.commitTurn(itemId);
    relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript });
    await settle(liveSockets);
  };
  /** A typed Send while the microphone is claimed by speech, as the clients send it. */
  const types = async (relay: Relay, text: string) => {
    const receipts = () => relay.received.filter(e => e.type === 'jarvis.voice.input_text.receipt');
    const before = receipts().length;
    relay.browser.send(JSON.stringify({
      type: 'jarvis.voice.input_text', clientMessageId: crypto.randomUUID(), text, microphoneSuspended: true,
    }));
    await until(() => receipts().length > before, 'typed receipt');
    return receipts().at(-1);
  };
  /** The provider answers the relay's own create: its `response.created` carries the tag of the Nth `response.create` sent. */
  const created = (relay: Relay, createIndex: number, id: string) => {
    const tag = (creates(relay)[createIndex]!.response as { metadata: { jarvis_create: string } }).metadata.jarvis_create;
    relay.sendUpstream({ type: 'response.created', response: { id, metadata: { jarvis_create: tag } } });
  };
  const speakAudio = (relay: Relay, id: string) =>
    relay.sendUpstream({ type: 'response.output_audio.delta', response_id: id, delta: Buffer.alloc(64, 3).toString('base64') });
  const finishReply = (relay: Relay, id: string, transcript: string) => {
    relay.sendUpstream({ type: 'response.output_audio_transcript.done', response_id: id, transcript });
    relay.sendUpstream({ type: 'response.done', response: { id, status: 'completed' } });
  };
  const reply = (relay: Relay, createIndex: number, id: string, transcript: string) => {
    created(relay, createIndex, id);
    speakAudio(relay, id);
    finishReply(relay, id, transcript);
  };
  const trace = (relay: Relay) => relay.upstreamEvents.flatMap(event => {
    const item = event.item as { type?: string; call_id?: string } | undefined;
    if (event.type === 'response.create') return ['create'];
    if (item?.type === 'function_call_output') return [`output:${item.call_id}`];
    if (item?.type === 'message') return ['typed'];
    return [];
  });
  const target = (id: string) => ({ callId: `call_${id}`, responseId: `resp_call_${id}`, delegationId: `call_${id}` });

  it('delivers an unrelated lookup once after a spoken and then typed correction, spoken after the newer reply and never in place of it', async () => {
    const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
    const work = workHost();
    const pi = lookups({ 'How is the gauge doing?': 'The gauge is at 42 percent.' });
    const relay = await startRelay(storeFor('wk1', writes), pi.agent, undefined, { headers: windowsHeaders, workControl: work.host });
    micOn(relay);
    await ask(relay, 'gauge', 'How is the gauge doing?');
    await until(() => pi.ran.length === 1, 'lookup started');

    // Dan speaks over Jarvis and is answered; then he types a correction about something else.
    await speaks(relay, 'item_cut', 'Wait, what time is it');
    relay.sendUpstream({ type: 'response.created', response: { id: 'resp_spoken' } });
    speakAudio(relay, 'resp_spoken');
    finishReply(relay, 'resp_spoken', 'It is noon.');
    await settle(liveSockets);
    expect(await types(relay, 'And in Tokyo?')).toMatchObject({ status: 'accepted' });
    expect(pi.aborted('How is the gauge doing?')).toBe(false);
    expect(work.controls.get('wk1')!.activeWork()).toEqual([target('gauge')]);
    expect(trace(relay)).toEqual(['typed', 'create']);

    // The newer reply is being spoken when the lookup finishes: the result reaches the model at once and is spoken afterwards.
    created(relay, 0, 'resp_typed');
    speakAudio(relay, 'resp_typed');
    pi.finish('How is the gauge doing?');
    await until(() => outputOf(relay, 'gauge') !== undefined, 'lookup result handed over');
    expect(outputOf(relay, 'gauge')).toEqual({ ok: true, outcome: 'ok', answer: 'The gauge is at 42 percent.' });
    expect(trace(relay)).toEqual(['typed', 'create', 'output:call_gauge']);
    finishReply(relay, 'resp_typed', 'It is 9 p.m. there.');
    await until(() => creates(relay).length === 2, 'result spoken after the newer reply');
    reply(relay, 1, 'resp_resume', 'The gauge is at 42 percent.');
    await settle(liveSockets);

    expect(trace(relay)).toEqual(['typed', 'create', 'output:call_gauge', 'create']);
    expect(pi.ran).toEqual(['How is the gauge doing?']);
    expect(work.controls.get('wk1')!.activeWork()).toEqual([]);
    expect(writes.map(write => `${write.role}: ${write.text}`)).toEqual([
      'dan: How is the gauge doing?',
      'dan: Wait, what time is it',
      'jarvis: It is noon.',
      'dan: And in Tokyo?',
      'jarvis: It is 9 p.m. there.',
      'jarvis: The gauge is at 42 percent.',
    ]);
  });

  it('keeps two concurrent lookups apart: a named stop ends only that one, and nothing runs or is delivered twice', async () => {
    const work = workHost();
    const pi = lookups({ 'Weather in Aarhus?': 'Sunny in Aarhus.', 'Weather in Oslo?': 'Rain in Oslo.' });
    const relay = await startRelay(storeFor('wk2'), pi.agent, undefined, { headers: windowsHeaders, workControl: work.host });
    micOn(relay);
    await ask(relay, 'one', 'Weather in Aarhus?');
    await until(() => pi.ran.length === 1, 'first lookup started');
    await ask(relay, 'two', 'Weather in Oslo?');
    await until(() => pi.ran.length === 2, 'second lookup started');
    const control = work.controls.get('wk2')!;
    expect(control.activeWork()).toEqual([target('one'), target('two')]);
    expect(functionOutputs(relay.upstreamEvents)).toEqual([]);

    // Dan names the first lookup. Only that one ends, and it says so instead of answering.
    expect(control.stopWork({ callId: 'call_one' })).toBe(1);
    await until(() => outputOf(relay, 'one') !== undefined, 'stopped lookup reported');
    expect(outputOf(relay, 'one')).toMatchObject({ ok: false, status: 'interrupted_after_dispatch' });
    expect(outputOf(relay, 'one')).not.toHaveProperty('answer');
    expect(pi.aborted('Weather in Aarhus?')).toBe(true);
    expect(pi.aborted('Weather in Oslo?')).toBe(false);
    expect(control.activeWork()).toEqual([target('two')]);
    expect(control.stopWork({ callId: 'call_one' })).toBe(0);
    expect(control.stopWork({ callId: 'call_unknown' })).toBe(0);

    // The other one finishes normally; the stopped one cannot deliver anything late.
    pi.finish('Weather in Aarhus?');
    pi.finish('Weather in Oslo?');
    await until(() => outputOf(relay, 'two') !== undefined && creates(relay).length === 1, 'second lookup delivered');
    expect(outputOf(relay, 'two')).toEqual({ ok: true, outcome: 'ok', answer: 'Rain in Oslo.' });
    created(relay, 0, 'resp_resume_two');

    // The model repeats the completed calls, or asks the same thing again in the resumed response: nothing runs or is sent twice.
    relay.sendUpstream(completedToolResponse('call_two', VOICE_TOOL_ASK_JARVIS, { request: 'Weather in Oslo?' }));
    relay.sendUpstream(completedToolResponse('call_one', VOICE_TOOL_ASK_JARVIS, { request: 'Weather in Aarhus?' }));
    relay.sendUpstream(completedToolResponse('call_two_again', VOICE_TOOL_ASK_JARVIS, { request: 'Weather in Oslo?' }, 'resp_resume_two'));
    await until(() => outputOf(relay, 'two_again') !== undefined, 'repeat refused');
    expect(outputOf(relay, 'two_again')).toMatchObject({ ok: false, status: 'already_executed', doNotRetry: true });
    expect(functionOutputs(relay.upstreamEvents).map(o => o.callId).sort()).toEqual(['call_one', 'call_two', 'call_two_again']);
    expect(pi.ran).toEqual(['Weather in Aarhus?', 'Weather in Oslo?']);
    expect(JSON.stringify(relay.upstreamEvents)).not.toContain('Sunny in Aarhus');
    finishReply(relay, 'resp_resume_two', 'It rains in Oslo.');
    await settle(liveSockets);
    // Only the refusal of the repeated ask is answered; no result is spoken a second time.
    expect(trace(relay)).toEqual(['output:call_one', 'output:call_two', 'create', 'output:call_two_again', 'create']);
    expect(control.activeWork()).toEqual([]);
  });

  it('runs Dan\'s second ask once, on his own words, when the model only answered it in speech while the first lookup ran, and delivers each result once', async () => {
    const calendar = 'What is on my calendar today?';
    const tasks = 'Oh, and by the way, also check my tasks for today.';
    const pi = lookups({ [calendar]: 'Two meetings.', [tasks]: 'Three tasks.' });
    const relay = await startRelay(storeFor('fu1'), pi.agent);
    micOn(relay);
    await ask(relay, 'cal', calendar);
    await until(() => pi.ran.length === 1, 'calendar lookup started');

    // Dan speaks over the acknowledgement. The model answers him in speech and calls no tool while its first call is still pending.
    await speaks(relay, 'item_tasks', tasks);
    relay.sendUpstream({ type: 'response.created', response: { id: 'resp_spoken' } });
    speakAudio(relay, 'resp_spoken');
    finishReply(relay, 'resp_spoken', 'One moment.');
    await settle(liveSockets);
    expect(pi.ran).toEqual([calendar]);

    pi.finish(calendar);
    await until(() => outputOf(relay, 'cal') !== undefined && creates(relay).length === 1, 'calendar result handed over');
    expect(outputOf(relay, 'cal')).toEqual({ ok: true, outcome: 'ok', answer: 'Two meetings.' });

    // Speaking that result, the model makes the call it did not make before. It runs for the turn Dan said it in, never the model's wording.
    created(relay, 0, 'resp_resume_cal');
    relay.sendUpstream(completedToolResponse('call_tasks', VOICE_TOOL_ASK_JARVIS, { request: 'Check the tasks.' }, 'resp_resume_cal'));
    await until(() => pi.ran.length === 2, 'second ask started');
    expect(pi.ran).toEqual([calendar, tasks]);
    expect(outputOf(relay, 'tasks')).toBeUndefined();
    pi.finish(tasks);
    await until(() => outputOf(relay, 'tasks') !== undefined && creates(relay).length === 2, 'tasks result handed over');
    expect(outputOf(relay, 'tasks')).toEqual({ ok: true, outcome: 'ok', answer: 'Three tasks.' });

    // The tasks result is spoken for the tasks turn. A repeat of that call, or of the first one, runs nothing and delivers nothing twice.
    created(relay, 1, 'resp_resume_tasks');
    relay.sendUpstream(completedToolResponse('call_tasks_again', VOICE_TOOL_ASK_JARVIS, { request: tasks }, 'resp_resume_tasks'));
    await until(() => outputOf(relay, 'tasks_again') !== undefined, 'repeat refused');
    expect(outputOf(relay, 'tasks_again')).toMatchObject({ ok: false, status: 'already_executed', doNotRetry: true });
    finishReply(relay, 'resp_resume_tasks', 'You have three tasks.');
    await settle(liveSockets);

    // Dan's combined follow-up is a new turn of its own: the model calls from its own response and it runs once.
    const summary = 'Please summarize when they are both ready.';
    await ask(relay, 'summary', summary);
    await until(() => pi.ran.length === 3, 'summary started');
    pi.finish(summary);
    await until(() => outputOf(relay, 'summary') !== undefined && creates(relay).length === 4, 'summary handed over');
    expect(pi.ran).toEqual([calendar, tasks, summary]);
    expect(trace(relay)).toEqual([
      'output:call_cal', 'create', 'output:call_tasks', 'create', 'output:call_tasks_again', 'create', 'output:call_summary', 'create',
    ]);
    const sent = JSON.stringify(relay.upstreamEvents);
    expect(sent.split('Two meetings.').length - 1).toBe(1);
    expect(sent.split('Three tasks.').length - 1).toBe(1);
  });

  it('runs a typed second ask that was answered in speech while the first lookup ran, and never runs the first ask again for it', async () => {
    const work = workHost();
    const calendar = 'What is on my calendar today?';
    const typed = 'And check my tasks for today.';
    const pi = lookups({ [calendar]: 'Two meetings.', [typed]: 'Three tasks.' });
    const relay = await startRelay(storeFor('fu2'), pi.agent, undefined, { headers: windowsHeaders, workControl: work.host });
    micOn(relay);
    await ask(relay, 'cal', calendar);
    await until(() => pi.ran.length === 1, 'calendar lookup started');

    expect(await types(relay, typed)).toMatchObject({ status: 'accepted' });
    created(relay, 0, 'resp_typed');
    speakAudio(relay, 'resp_typed');
    finishReply(relay, 'resp_typed', 'I will look.');
    await settle(liveSockets);
    expect(pi.ran).toEqual([calendar]);
    expect(work.controls.get('fu2')!.activeWork()).toEqual([target('cal')]);

    pi.finish(calendar);
    await until(() => outputOf(relay, 'cal') !== undefined && creates(relay).length === 2, 'calendar result handed over');
    // The model's call names a new request, so it is a fresh ask: what runs is Dan's one unserved typed turn, in his own words.
    created(relay, 1, 'resp_resume_cal');
    relay.sendUpstream(completedToolResponse('call_typed_tasks', VOICE_TOOL_ASK_JARVIS, { request: 'Check the tasks.' }, 'resp_resume_cal'));
    await until(() => pi.ran.length === 2, 'typed ask started');
    expect(pi.ran).toEqual([calendar, typed]);
    expect(work.controls.get('fu2')!.activeWork().map(w => w.callId)).toEqual(['call_typed_tasks']);
    pi.finish(typed);
    await until(() => outputOf(relay, 'typed_tasks') !== undefined, 'typed result handed over');
    expect(outputOf(relay, 'typed_tasks')).toEqual({ ok: true, outcome: 'ok', answer: 'Three tasks.' });
    expect(pi.ran).toEqual([calendar, typed]);
  });

  it('never gives a repeated call to a turn that came before the ask it repeats, and a real repeat still runs nothing', async () => {
    const calendar = 'What is on my calendar today?';
    const pi = lookups({ [calendar]: 'Two meetings.' });
    const relay = await startRelay(storeFor('fu3'), pi.agent);
    micOn(relay);
    await speaks(relay, 'item_hello', 'Hello there');
    relay.sendUpstream({ type: 'response.created', response: { id: 'resp_hello' } });
    speakAudio(relay, 'resp_hello');
    finishReply(relay, 'resp_hello', 'Hello.');
    await settle(liveSockets);
    await ask(relay, 'cal', calendar);
    await until(() => pi.ran.length === 1, 'calendar lookup started');
    pi.finish(calendar);
    await until(() => outputOf(relay, 'cal') !== undefined && creates(relay).length === 1, 'calendar result handed over');

    created(relay, 0, 'resp_resume_cal');
    relay.sendUpstream(completedToolResponse('call_cal_again', VOICE_TOOL_ASK_JARVIS, { request: 'Check the tasks.' }, 'resp_resume_cal'));
    await until(() => outputOf(relay, 'cal_again') !== undefined, 'repeat refused');
    expect(outputOf(relay, 'cal_again')).toMatchObject({ ok: false, status: 'already_executed', doNotRetry: true });
    await settle(liveSockets);
    expect(pi.ran).toEqual([calendar]);
  });

  /** Dan's spoken turn over a running lookup, which the model answers in speech and calls no tool for. */
  const spokenOver = async (relay: Relay, id: string, text: string) => {
    await speaks(relay, `item_${id}`, text);
    relay.sendUpstream({ type: 'response.created', response: { id: `resp_${id}` } });
    speakAudio(relay, `resp_${id}`);
    finishReply(relay, `resp_${id}`, 'Okay.');
    await settle(liveSockets);
  };
  const calendarText = 'What is on my calendar today?';
  /** The first lookup is done and its result handed over; the response that speaks it is the first create. */
  const calendarDone = async (relay: Relay, pi: ReturnType<typeof lookups>) => {
    pi.finish(calendarText);
    await until(() => outputOf(relay, 'cal') !== undefined && creates(relay).length === 1, 'calendar result handed over');
    created(relay, 0, 'resp_resume_cal');
  };

  it('never runs a spoken correction as a second action when the model only repeats the first ask while speaking its result', async () => {
    const pi = lookups({ [calendarText]: 'Two meetings.' });
    const relay = await startRelay(storeFor('fu4'), pi.agent);
    micOn(relay);
    await ask(relay, 'cal', calendarText);
    await until(() => pi.ran.length === 1, 'calendar lookup started');
    await spokenOver(relay, 'fix', 'Actually, make that tomorrow.');
    await calendarDone(relay, pi);

    // The call is the first ask again, word for word: a real duplicate, however many turns Dan spoke since.
    relay.sendUpstream(completedToolResponse('call_repeat', VOICE_TOOL_ASK_JARVIS, { request: ` ${calendarText.toUpperCase()}` }, 'resp_resume_cal'));
    await until(() => outputOf(relay, 'repeat') !== undefined, 'repeat refused');
    expect(outputOf(relay, 'repeat')).toMatchObject({ ok: false, status: 'already_executed', doNotRetry: true });
    await settle(liveSockets);
    expect(pi.ran).toEqual([calendarText]);
  });

  it('claims no turn when a spoken cancel and the real second ask were both answered in speech, since only reading the words could tell them apart', async () => {
    const pi = lookups({ [calendarText]: 'Two meetings.' });
    const relay = await startRelay(storeFor('fu5'), pi.agent);
    micOn(relay);
    await ask(relay, 'cal', calendarText);
    await until(() => pi.ran.length === 1, 'calendar lookup started');
    await spokenOver(relay, 'cancel', 'No, never mind that.');
    await spokenOver(relay, 'tasks', 'Also check my tasks for today.');
    await calendarDone(relay, pi);

    relay.sendUpstream(completedToolResponse('call_tasks', VOICE_TOOL_ASK_JARVIS, { request: 'Check the tasks.' }, 'resp_resume_cal'));
    await until(() => outputOf(relay, 'tasks') !== undefined, 'call refused');
    expect(outputOf(relay, 'tasks')).toMatchObject({ ok: false, status: 'already_executed', doNotRetry: true });
    await settle(liveSockets);
    expect(pi.ran).toEqual([calendarText]);
  });

  it('never runs device control for a later turn Dan only had answered in speech', async () => {
    const pi = lookups({ [calendarText]: 'Two meetings.' });
    const relay = await startRelay(storeFor('fu6'), pi.agent, undefined, { headers: windowsHeaders });
    micOn(relay);
    await ask(relay, 'cal', calendarText);
    await until(() => pi.ran.length === 1, 'calendar lookup started');
    await spokenOver(relay, 'scroll', 'Scroll down a bit.');
    await calendarDone(relay, pi);

    relay.sendUpstream(completedToolResponse('call_scroll', VOICE_TOOL_CONTROL_WINDOWS, { request: 'Scroll down' }, 'resp_resume_cal'));
    await until(() => outputOf(relay, 'scroll') !== undefined, 'call refused');
    expect(outputOf(relay, 'scroll')).toMatchObject({ ok: false, status: 'refused_ambiguous' });
    expect(pi.ran).toEqual([calendarText]);
  });

  it('runs nothing for a spoken cancel while the first result is spoken, when the model calls no tool for it', async () => {
    const pi = lookups({ [calendarText]: 'Two meetings.' });
    const relay = await startRelay(storeFor('fu8'), pi.agent);
    micOn(relay);
    await ask(relay, 'cal', calendarText);
    await until(() => pi.ran.length === 1, 'calendar lookup started');
    await spokenOver(relay, 'cancel', 'No, never mind that.');
    await calendarDone(relay, pi);

    speakAudio(relay, 'resp_resume_cal');
    finishReply(relay, 'resp_resume_cal', 'Two meetings today.');
    await settle(liveSockets);
    expect(trace(relay)).toEqual(['output:call_cal', 'create']);
    expect(pi.ran).toEqual([calendarText]);
  });

  it('drops a resumed call that a typed Stop cut off, and runs nothing for the turn answered in speech', async () => {
    const pi = lookups({ [calendarText]: 'Two meetings.' });
    const relay = await startRelay(storeFor('fu7'), pi.agent, undefined, { headers: windowsHeaders });
    micOn(relay);
    await ask(relay, 'cal', calendarText);
    await until(() => pi.ran.length === 1, 'calendar lookup started');
    await spokenOver(relay, 'tasks', 'Also check my tasks for today.');
    await calendarDone(relay, pi);

    expect(await types(relay, 'Stop')).toMatchObject({ status: 'accepted' });
    relay.sendUpstream(completedToolResponse('call_late', VOICE_TOOL_ASK_JARVIS, { request: 'Check the tasks.' }, 'resp_resume_cal'));
    await settle(liveSockets);
    expect(outputOf(relay, 'late')).toBeUndefined();
    expect(pi.ran).toEqual([calendarText]);
  });

  /** Dan's first ask runs; he then says `second` over it (answered in speech only); the model's resume call says `resumeRequest`. */
  const secondWhileRunning = async (key: string, first: string, second: string, resumeRequest: string) => {
    const pi = lookups({ [first]: 'Done.', [second]: 'Done.' });
    const relay = await startRelay(storeFor(key), pi.agent);
    micOn(relay);
    await ask(relay, 'first', first);
    await until(() => pi.ran.length === 1, 'first ask started');
    await spokenOver(relay, 'second', second);
    pi.finish(first);
    await until(() => outputOf(relay, 'first') !== undefined && creates(relay).length === 1, 'first result handed over');
    created(relay, 0, 'resp_resume_first');
    relay.sendUpstream(completedToolResponse('call_resume', VOICE_TOOL_ASK_JARVIS, { request: resumeRequest }, 'resp_resume_first'));
    return { pi, relay };
  };

  it('writes a task once when Dan repeats it word for word while it runs and the model restates it in new words', async () => {
    const { pi, relay } = await secondWhileRunning('fu9', 'Add buy milk to my tasks.', 'add  Buy milk, to my tasks!', 'Create a task: buy milk');
    await until(() => outputOf(relay, 'resume') !== undefined, 'repeat refused');
    expect(outputOf(relay, 'resume')).toMatchObject({ ok: false, status: 'already_executed', doNotRetry: true });
    await settle(liveSockets);
    expect(pi.ran).toEqual(['Add buy milk to my tasks.']);
  });

  it.each([
    ['milk and eggs', 'Add buy milk to my tasks.', 'Add buy milk and eggs to my tasks.'],
    ['a minus sign', 'Set the freezer to -5 degrees.', 'Set the freezer to 5 degrees.'],
  ])('still runs the second ask when Dan\'s words differ in meaning (%s)', async (_label, first, second) => {
    const { pi, relay } = await secondWhileRunning(`fu10_${_label.replaceAll(' ', '_')}`, first, second, 'Create a task');
    await until(() => pi.ran.length === 2, 'second ask started');
    expect(pi.ran).toEqual([first, second]);
    pi.finish(second);
    await until(() => outputOf(relay, 'resume') !== undefined, 'second result handed over');
  });

  it('runs an ask Dan said twice while the first lookup ran exactly once', async () => {
    const tasks = 'Also check my tasks for today.';
    const pi = lookups({ [calendarText]: 'Two meetings.', [tasks]: 'Three tasks.' });
    const relay = await startRelay(storeFor('fu11'), pi.agent);
    micOn(relay);
    await ask(relay, 'cal', calendarText);
    await until(() => pi.ran.length === 1, 'calendar lookup started');
    await spokenOver(relay, 'tasks1', tasks);
    await spokenOver(relay, 'tasks2', tasks);
    await calendarDone(relay, pi);
    relay.sendUpstream(completedToolResponse('call_tasks', VOICE_TOOL_ASK_JARVIS, { request: 'Check the tasks.' }, 'resp_resume_cal'));
    await until(() => pi.ran.length === 2, 'repeated ask started once');
    expect(pi.ran).toEqual([calendarText, tasks]);
    await settle(liveSockets);
    expect(pi.ran).toEqual([calendarText, tasks]);
  });

  it('never claims a turn that a later turn already replaced by actually running', async () => {
    const eggs = 'Actually, add eggs instead.';
    const pi = lookups({ [calendarText]: 'Two meetings.', [eggs]: 'Done.' });
    const relay = await startRelay(storeFor('fu12'), pi.agent);
    micOn(relay);
    await ask(relay, 'cal', calendarText);
    await until(() => pi.ran.length === 1, 'calendar lookup started');
    await spokenOver(relay, 'milk', 'Add milk to my tasks.');
    await ask(relay, 'eggs', eggs);
    await until(() => pi.ran.length === 2, 'correction started');
    await calendarDone(relay, pi);

    relay.sendUpstream(completedToolResponse('call_late', VOICE_TOOL_ASK_JARVIS, { request: 'Add milk to my tasks' }, 'resp_resume_cal'));
    await until(() => outputOf(relay, 'late') !== undefined, 'call refused');
    expect(outputOf(relay, 'late')).toMatchObject({ ok: false, status: 'already_executed', doNotRetry: true });
    await settle(liveSockets);
    expect(pi.ran).toEqual([calendarText, eggs]);
  });

  it('a spoken Stop ends every running lookup, unrelated ones included, and what Dan asks next still runs', async () => {
    const work = workHost();
    const pi = lookups({ q1: 'a1', q2: 'a2', 'Check my calendar.': 'Free.' });
    const relay = await startRelay(storeFor('stop1'), pi.agent, undefined, { headers: windowsHeaders, workControl: work.host });
    micOn(relay);
    await ask(relay, 'j1', 'q1');
    await until(() => pi.ran.length === 1, 'first lookup started');
    await ask(relay, 'j2', 'q2');
    await until(() => pi.ran.length === 2, 'second lookup started');

    await speaks(relay, 'item_stop', 'Stop.');
    await until(() => outputOf(relay, 'j1') !== undefined && outputOf(relay, 'j2') !== undefined, 'every lookup stopped');
    expect([pi.aborted('q1'), pi.aborted('q2')]).toEqual([true, true]);
    expect([outputOf(relay, 'j1'), outputOf(relay, 'j2')]).toMatchObject([
      { status: 'interrupted_after_dispatch', uncertainEffect: true }, { status: 'interrupted_after_dispatch', uncertainEffect: true },
    ]);
    expect(work.controls.get('stop1')!.activeWork()).toEqual([]);
    // A tool the model calls for the Stop itself runs nothing.
    relay.sendUpstream(completedToolResponse('call_stop', VOICE_TOOL_ASK_JARVIS, { request: 'Stop' }));
    await until(() => outputOf(relay, 'stop') !== undefined, 'stop call answered');
    expect(outputOf(relay, 'stop')).toMatchObject({ status: 'cancelled_before_dispatch' });
    expect(pi.ran).toEqual(['q1', 'q2']);
    expect(relay.browser.readyState).toBe(WebSocket.OPEN);

    await ask(relay, 'fresh', 'Check my calendar.');
    await until(() => pi.ran.length === 3, 'the work asked after Stop');
    expect(pi.aborted('Check my calendar.')).toBe(false);
  });

  it('keeps a running lookup when Dan types Stop rather than saying it', async () => {
    const pi = lookups({ q1: 'a1' });
    const relay = await startRelay(storeFor('stop_typed'), pi.agent, undefined, { headers: windowsHeaders });
    micOn(relay);
    await ask(relay, 'j1', 'q1');
    await until(() => pi.ran.length === 1, 'lookup started');
    expect(await types(relay, 'Stop')).toMatchObject({ status: 'accepted' });
    await settle(liveSockets);
    expect(pi.aborted('q1')).toBe(false);
  });

  it.each(['Don’t stop.', 'Stop the timer.', 'Stop ikke.', 'Stop det.'])('keeps a running lookup when Dan says %j', async said => {
    const pi = lookups({ q1: 'a1' });
    const relay = await startRelay(storeFor(`stop2_${said.replaceAll(/\W/gu, '')}`), pi.agent, undefined, { headers: windowsHeaders });
    micOn(relay);
    await ask(relay, 'j1', 'q1');
    await until(() => pi.ran.length === 1, 'lookup started');
    await speaks(relay, 'item_said', said);
    await settle(liveSockets);
    expect(pi.aborted('q1')).toBe(false);
    expect(outputOf(relay, 'j1')).toBeUndefined();
  });

  it('runs what follows Stop in the same turn, and does not take Jarvis saying stop for Dan\'s Stop', async () => {
    const request = 'Stop. Check my calendar.';
    const pi = lookups({ q1: 'a1', q2: 'a2', [request]: 'Free.' });
    const relay = await startRelay(storeFor('stop3'), pi.agent, undefined, { headers: windowsHeaders });
    micOn(relay);
    await ask(relay, 'j1', 'q1');
    await until(() => pi.ran.length === 1, 'lookup started');
    await ask(relay, 'j2', request);
    await until(() => pi.ran.length === 2, 'the request after Stop started');
    expect(pi.aborted('q1')).toBe(true);
    expect(pi.aborted(request)).toBe(false);

    // Jarvis says "stop" while the microphone hears it: that is not Dan.
    await speaks(relay, 'item_q', 'What can you do?');
    relay.sendUpstream({ type: 'response.created', response: { id: 'resp_said' } });
    speakAudio(relay, 'resp_said');
    relay.sendUpstream({ type: 'response.output_audio_transcript.delta', response_id: 'resp_said', item_id: 'out_said', delta: 'Just say stop.' });
    await settle(liveSockets);
    await speaks(relay, 'item_echo', 'Stop.');
    await settle(liveSockets);
    expect(pi.aborted(request)).toBe(false);
  });

  const unclear = 'I heard “Stop” while I was saying it myself, so no work was stopped. Say “Stop” again if you meant it.';
  /** One running lookup, and Jarvis's replies sent to the device with their audio length and words. */
  const stopOverReplies = async (session: string) => {
    const writes: Array<{ id: string; role: string; text: string; model: string | null }> = [];
    const pi = lookups({ q1: 'a1' });
    const relay = await startRelay(storeFor(session, writes), pi.agent, undefined, { headers: windowsHeaders });
    micOn(relay);
    await ask(relay, 'j1', 'q1');
    await until(() => pi.ran.length === 1, 'lookup started');
    const say = async (id: string, ms: number, transcript: string) => {
      relay.sendUpstream({ type: 'response.created', response: { id } });
      relay.sendUpstream({ type: 'response.output_audio.delta', response_id: id, delta: Buffer.alloc(48 * ms, 3).toString('base64') });
      finishReply(relay, id, transcript);
      await settle(liveSockets);
    };
    const told = () => writes.filter(message => message.text === unclear);
    return { relay, say, told, stopped: () => pi.aborted('q1') };
  };

  it.each(['queued, not yet playing', 'playing and saying "bus stop" mid-sentence'])(
    'stops the work at once when the reply saying "stop" is %s', async state => {
      const call = await stopOverReplies(state.startsWith('queued') ? 'stopQueued' : 'stopMention');
      if (state.startsWith('queued')) await call.say('resp_day', 5_000, 'Here is your day.');
      await call.say('resp_bus', 2_000, state.startsWith('queued') ? 'Just say stop.' : 'The bus stop is closed.');
      await speaks(call.relay, 'item_stop', 'Stop.');
      await until(() => call.stopped() === true, 'the lookup to stop');
      expect(call.told()).toEqual([]);
    });

  it('says so instead of silently ignoring a Stop its own playing words may explain, and the next Stop works', async () => {
    const call = await stopOverReplies('stopPlaying');
    await call.say('resp_say', 5_000, 'Just say stop.');
    await speaks(call.relay, 'item_stop', 'Stop.');
    await until(() => call.told().length === 1, 'the honest answer');
    expect(call.stopped()).toBe(false);
    await speaks(call.relay, 'item_again', 'Stop.');
    await until(() => call.stopped() === true, 'the lookup to stop');
    expect(call.told()).toHaveLength(1);
  });

  it('still takes a queued "stop" for Jarvis\'s own once the device finished the reply before it early', async () => {
    const call = await stopOverReplies('stopEarly');
    await call.say('resp_day', 5_000, 'Here is your day.');
    await call.say('resp_bus', 2_000, 'Just say stop.');
    const completed = call.relay.received.filter(event => event.type === 'jarvis.voice.response.completed');
    call.relay.browser.send(JSON.stringify({ type: 'jarvis.voice.playback.completed', responseId: completed.at(-2)!.responseId, audible: true }));
    await settle(liveSockets);
    await speaks(call.relay, 'item_stop', 'Stop.');
    await until(() => call.told().length === 1, 'the honest answer');
    expect(call.stopped()).toBe(false);
  });

  it('never aborts a running lookup because more are running, and one stop-all ends every one of them', async () => {
    const work = workHost();
    const texts = ['q1', 'q2', 'q3', 'q4', 'q5'];
    const pi = lookups(Object.fromEntries(texts.map(text => [text, `answer ${text}`])));
    const relay = await startRelay(storeFor('wk3'), pi.agent, undefined, { headers: windowsHeaders, workControl: work.host });
    micOn(relay);
    for (const [index, text] of texts.entries()) {
      await ask(relay, `j${index + 1}`, text);
      await until(() => pi.ran.length === index + 1, `lookup ${index + 1} started`);
    }
    await settle(liveSockets);
    // The fifth lookup starts without the oldest being aborted or reported.
    expect(texts.filter(text => pi.aborted(text) === true)).toEqual([]);
    expect(outputOf(relay, 'j1')).toBeUndefined();
    const control = work.controls.get('wk3')!;
    expect(control.activeWork().map(t => t.callId)).toEqual(['call_j1', 'call_j2', 'call_j3', 'call_j4', 'call_j5']);

    expect(control.stopWork('all')).toBe(5);
    await until(() => ['j1', 'j2', 'j3', 'j4', 'j5'].every(id => outputOf(relay, id) !== undefined), 'every lookup stopped');
    for (const id of ['j1', 'j2', 'j3', 'j4', 'j5']) expect(outputOf(relay, id)).toMatchObject({ ok: false, status: 'interrupted_after_dispatch' });
    expect(texts.filter(text => pi.aborted(text) !== true)).toEqual([]);
    expect(control.activeWork()).toEqual([]);
    expect(control.stopWork('all')).toBe(0);
    expect(pi.ran).toEqual(texts);
    expect(creates(relay)).toHaveLength(0);
  });

  it('stops a lookup only when every id supplied names it, and only for the owner and conversation it was registered under', async () => {
    const work = workHost();
    const pi = lookups({ 'Weather in Aarhus?': 'Sunny.', 'Weather in Oslo?': 'Rain.' });
    const relay = await startRelay(storeFor('wk8'), pi.agent, undefined, { headers: windowsHeaders, workControl: work.host });
    micOn(relay);
    await ask(relay, 'one', 'Weather in Aarhus?');
    await until(() => pi.ran.length === 1, 'first lookup started');
    await ask(relay, 'two', 'Weather in Oslo?');
    await until(() => pi.ran.length === 2, 'second lookup started');
    const control = work.controls.get('wk8')!;
    // The host verifies the principal against the owner the relay registered, and the conversation it registered under.
    expect(work.controls.ownerOf('wk8')).toBe(relay.owner);
    expect(work.controls.get('wk8-other')).toBeUndefined();

    // Nothing named, one id from each lookup, an id of a response that never was, or a delegation of the other one: nothing ends.
    expect(control.stopWork({})).toBe(0);
    expect(control.stopWork({ callId: 'call_one', responseId: target('two').responseId })).toBe(0);
    expect(control.stopWork({ callId: 'call_two', delegationId: target('one').delegationId })).toBe(0);
    expect(control.stopWork({ callId: 'call_one', responseId: 'resp_stale' })).toBe(0);
    expect(control.stopWork({ responseId: 'resp_stale' })).toBe(0);
    expect(control.stopWork({ delegationId: 'call_unknown' })).toBe(0);
    expect([pi.aborted('Weather in Aarhus?'), pi.aborted('Weather in Oslo?')]).toEqual([false, false]);
    expect(control.activeWork()).toEqual([target('one'), target('two')]);
    expect(functionOutputs(relay.upstreamEvents)).toEqual([]);

    // Every id supplied agrees on one lookup: that one ends, and the other keeps running and delivers.
    expect(control.stopWork(target('one'))).toBe(1);
    await until(() => outputOf(relay, 'one') !== undefined, 'named lookup stopped');
    expect(outputOf(relay, 'one')).toMatchObject({ ok: false, status: 'interrupted_after_dispatch' });
    expect(pi.aborted('Weather in Oslo?')).toBe(false);
    expect(control.stopWork(target('one'))).toBe(0);
    pi.finish('Weather in Oslo?');
    await until(() => outputOf(relay, 'two') !== undefined, 'other lookup delivered');
    expect(outputOf(relay, 'two')).toEqual({ ok: true, outcome: 'ok', answer: 'Rain.' });
  });

  it('ends the lookup of a response together with the sibling calls it carried, and nothing else', async () => {
    const work = workHost();
    const pi = lookups({ 'Weather in Aarhus?': 'Sunny.', 'Weather in Oslo?': 'Rain.' });
    const relay = await startRelay(storeFor('wk9'), pi.agent, undefined, { headers: windowsHeaders, workControl: work.host });
    micOn(relay);
    await ask(relay, 'other', 'Weather in Oslo?');
    await until(() => pi.ran.length === 1, 'unrelated lookup started');

    relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_sib' });
    await relay.commitTurn('item_sib');
    relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Weather in Aarhus?' });
    relay.sendUpstream({
      type: 'response.done',
      response: {
        id: 'resp_sib',
        status: 'completed',
        output: [
          { type: 'function_call', call_id: 'call_lookup', name: VOICE_TOOL_ASK_JARVIS, arguments: JSON.stringify({ request: 'Weather in Aarhus?' }) },
          { type: 'function_call', call_id: 'call_sibling', name: 'not_a_jarvis_tool', arguments: '{}' },
        ],
      },
    });
    await until(() => pi.ran.length === 2, 'sibling response lookup started');
    const control = work.controls.get('wk9')!;
    expect(control.activeWork().map(t => t.callId)).toEqual(['call_other', 'call_lookup']);
    expect(outputOf(relay, 'sibling')).toBeUndefined();

    // The response's id alone names the whole response; the call of the other response is untouched.
    expect(control.stopWork({ responseId: 'resp_sib' })).toBe(1);
    await until(() => outputOf(relay, 'lookup') !== undefined && outputOf(relay, 'sibling') !== undefined, 'response stopped');
    expect(outputOf(relay, 'lookup')).toMatchObject({ ok: false, status: 'interrupted_after_dispatch' });
    expect(outputOf(relay, 'sibling')).toMatchObject({ ok: false, status: 'cancelled_before_dispatch' });
    expect(functionOutputs(relay.upstreamEvents).filter(o => o.callId === 'call_sibling')).toHaveLength(1);
    expect(pi.aborted('Weather in Aarhus?')).toBe(true);
    expect(pi.aborted('Weather in Oslo?')).toBe(false);
    expect(outputOf(relay, 'other')).toBeUndefined();
    expect(control.activeWork().map(t => t.callId)).toEqual(['call_other']);
  });

  it('keeps a dispatched lookup when a later response mixes controls, and gives the mixed calls their own refusal', async () => {
    const work = workHost();
    const pi = lookups({ 'Weather in Aarhus?': 'Sunny.' });
    const relay = await startRelay(storeFor('wk13'), pi.agent, undefined, { headers: windowsHeaders, workControl: work.host });
    micOn(relay);
    await ask(relay, 'kept', 'Weather in Aarhus?');
    await until(() => pi.ran.length === 1, 'lookup started');

    await speaks(relay, 'item_mix', 'Close the tab and read the mail');
    relay.sendUpstream({
      type: 'response.done',
      response: {
        id: 'resp_mix',
        status: 'completed',
        output: [
          { type: 'function_call', call_id: 'call_mix_a', name: VOICE_TOOL_CONTROL_WINDOWS, arguments: JSON.stringify({ request: 'Close the tab' }) },
          { type: 'function_call', call_id: 'call_mix_b', name: VOICE_TOOL_ASK_JARVIS, arguments: JSON.stringify({ request: 'Read the mail' }) },
        ],
      },
    });
    await until(() => outputOf(relay, 'mix_b') !== undefined, 'mixed calls refused');
    expect(outputOf(relay, 'mix_a')).toMatchObject({ ok: false, status: 'refused_ambiguous' });
    expect(outputOf(relay, 'mix_b')).toMatchObject({ ok: false, status: 'refused_ambiguous' });

    // The refusal is for the mixed calls only: the lookup that was already dispatched is neither stopped nor reported.
    expect(pi.aborted('Weather in Aarhus?')).toBe(false);
    expect(outputOf(relay, 'kept')).toBeUndefined();
    expect(work.controls.get('wk13')!.activeWork()).toEqual([target('kept')]);
    pi.finish('Weather in Aarhus?');
    await until(() => outputOf(relay, 'kept') !== undefined, 'lookup delivered');
    expect(outputOf(relay, 'kept')).toEqual({ ok: true, outcome: 'ok', answer: 'Sunny.' });
    expect(pi.ran).toEqual(['Weather in Aarhus?']);
  });

  it('speaks two results once when the resume created with both in view finished speaking', async () => {
    const logs: string[] = [];
    const work = workHost();
    const pi = lookups({ 'Weather in Aarhus?': 'Sunny.', 'Weather in Oslo?': 'Rain.' });
    const relay = await startRelay(storeFor('wk14'), pi.agent, logs, { headers: windowsHeaders, workControl: work.host });
    micOn(relay);
    await ask(relay, 'one', 'Weather in Aarhus?');
    await until(() => pi.ran.length === 1, 'first lookup started');
    await ask(relay, 'two', 'Weather in Oslo?');
    await until(() => pi.ran.length === 2, 'second lookup started');

    // A newer typed turn is being answered when both lookups finish, so both results are in the conversation before either is spoken.
    expect(await types(relay, 'And in Tokyo?')).toMatchObject({ status: 'accepted' });
    created(relay, 0, 'resp_busy');
    speakAudio(relay, 'resp_busy');
    pi.finish('Weather in Aarhus?');
    pi.finish('Weather in Oslo?');
    await until(() => outputOf(relay, 'one') !== undefined && outputOf(relay, 'two') !== undefined, 'both results handed over');
    expect(trace(relay)).toEqual(['typed', 'create', 'output:call_one', 'output:call_two']);
    finishReply(relay, 'resp_busy', 'It is 9 p.m. there.');
    await until(() => creates(relay).length === 2, 'results spoken after the newer reply');
    reply(relay, 1, 'resp_both', 'Sunny in Aarhus and rain in Oslo.');
    await settle(liveSockets);
    await settle(liveSockets);

    // One spoken answer carries both results: the second turn's result is not owed another response.
    expect(trace(relay)).toEqual(['typed', 'create', 'output:call_one', 'output:call_two', 'create']);
    expect(logs.filter(line => line.includes('voice.resume_covered'))).toHaveLength(1);
    expect(work.controls.get('wk14')!.activeWork()).toEqual([]);
    expect(pi.ran).toEqual(['Weather in Aarhus?', 'Weather in Oslo?']);
  });

  it('keeps a lookup running when a shared tab is revoked, but the revoked grant reads nothing more', async () => {
    const work = workHost();
    const tabId = `web-${crypto.randomUUID()}`;
    const grant = crypto.randomUUID();
    const live: { relay?: Relay; sessionId?: string } = {};
    const read = () => live.relay!.broker.windowsBrowser.request(
      live.relay!.owner, live.sessionId!, { kind: 'inspect', tabId }, new AbortController().signal, grant,
    );
    const bound: Array<WindowsTurnOrigin | undefined> = [];
    const pi = lookups({ 'What is on this tab?': 'I could not read the tab any more.', 'And now?': 'A forecast.' }, {
      'What is on this tab?': async () => { await expect(read()).rejects.toThrow(/Sharing ended/u); },
    });
    // The origin as the turn was started with it, which is what its tools check for the rest of the run.
    const agent: PiVoiceAgent = {
      stream: (input, instructions, signal) => {
        bound.push(windowsOriginForMessage(live.relay!.owner, input.messageId));
        return pi.agent.stream(input, instructions, signal);
      },
    };
    const relay = await startRelay(storeFor('wk4'), agent, undefined, { workControl: work.host });
    live.relay = relay;
    micOn(relay);
    const lease = crypto.randomUUID();
    const connection = relay.broker.connect(relay.owner, () => true, false, lease);
    live.sessionId = connection.sessionId;
    relay.broker.updateSnapshot(relay.owner, connection.sessionId, {
      device: { kind: 'desktop' }, windows: [{ viewId: tabId, title: 'Forecast' }], contextPanelOpen: true,
    }, lease);
    relay.broker.windowsBrowser.connect(relay.owner, connection.sessionId, () => true);
    const origin = { sessionId: connection.sessionId, surface: 'browser', tabId };
    relay.browser.send(JSON.stringify({ type: 'jarvis.voice.input_audio.append', audio: 'AAE=', windowsOrigin: origin }));
    await until(() => relay.upstreamEvents.some(e => e.type === 'input_audio_buffer.append'), 'audio bound to the tab');
    relay.browser.send(JSON.stringify({ type: 'jarvis.voice.windows.context', revision: 1, windowsOrigin: origin, windowsTabGrant: grant }));
    await until(() => relay.received.some(e => e.type === 'jarvis.voice.windows.context.result' && e.applied === true), 'tab shared');

    await ask(relay, 'tab', 'What is on this tab?');
    await until(() => pi.ran.length === 1, 'lookup started');
    await speaks(relay, 'item_cut', 'Hold on');
    expect(pi.aborted('What is on this tab?')).toBe(false);
    expect(bound[0]!.held?.()).not.toBe(false);

    // Dan stops sharing the tab: access ends at once, the lookup itself is not cancelled and reports what happened.
    relay.browser.send(JSON.stringify({ type: 'jarvis.voice.windows.context', revision: 2, windowsOrigin: origin }));
    await until(() => relay.received.some(e => e.type === 'jarvis.voice.windows.context.result' && e.revision === 2 && e.applied === true), 'tab unshared');
    await expect(read()).rejects.toThrow(/Sharing ended/u);
    expect(pi.aborted('What is on this tab?')).toBe(false);
    // Nor PC apps or Notes: the running turn does not fall back to what an unshared request may do.
    expect(bound[0]!.held?.()).toBe(false);
    pi.finish('What is on this tab?');
    await until(() => outputOf(relay, 'tab') !== undefined, 'lookup answered');
    expect(outputOf(relay, 'tab')).toEqual({ ok: true, outcome: 'ok', answer: 'I could not read the tab any more.' });
    expect(bound[0]).toMatchObject({ tabId, grant });

    const shared = crypto.randomUUID();
    relay.browser.send(JSON.stringify({ type: 'jarvis.voice.windows.context', revision: 3, windowsOrigin: origin, windowsTabGrant: shared }));
    await until(() => relay.received.some(e => e.type === 'jarvis.voice.windows.context.result' && e.revision === 3 && e.applied === true), 'tab shared again');
    await ask(relay, 'again', 'And now?');
    await until(() => pi.ran.length === 2, 'next lookup started');
    expect(bound[1]).toMatchObject({ tabId, grant: shared });
    expect(bound[1]!.held?.()).not.toBe(false);
    expect(bound[0]!.held?.()).toBe(false);
    pi.finish('And now?');
  });

  it('ends every running lookup when the call ends, and delivers nothing afterwards', async () => {
    const work = workHost();
    const pi = lookups({ 'Weather in Aarhus?': 'Sunny.', 'Weather in Oslo?': 'Rain.' });
    const relay = await startRelay(storeFor('wk5'), pi.agent, undefined, { headers: windowsHeaders, workControl: work.host });
    micOn(relay);
    await ask(relay, 'one', 'Weather in Aarhus?');
    await until(() => pi.ran.length === 1, 'first lookup started');
    await ask(relay, 'two', 'Weather in Oslo?');
    await until(() => pi.ran.length === 2, 'second lookup started');
    await speaks(relay, 'item_cut', 'Hold on');
    const control = work.controls.get('wk5')!;
    expect(control.activeWork()).toHaveLength(2);

    relay.browser.send(JSON.stringify({ type: 'jarvis.session.end' }));
    await until(() => relay.received.some(e => e.type === 'jarvis.session.ended'), 'call ended');
    expect([pi.aborted('Weather in Aarhus?'), pi.aborted('Weather in Oslo?')]).toEqual([true, true]);
    expect(work.controls.has('wk5')).toBe(false);
    expect(control.stopWork('all')).toBe(0);
    pi.finish('Weather in Aarhus?');
    pi.finish('Weather in Oslo?');
    await settle(liveSockets);
    expect(functionOutputs(relay.upstreamEvents)).toEqual([]);
    expect(creates(relay)).toHaveLength(0);
    expect(pi.ran).toHaveLength(2);
  });

  describe('a reminder draft save', () => {
    const receipt = {
      tool: 'memory_remember', effect: 'action', outcome: 'ok', changed: true, targetIds: ['rem_101'],
      contentDigests: { content: createHash('sha256').update(stagedDraftText).digest('hex') },
    } as const;
    const saving = () => lookups({ 'save that': 'Saved your reminder.' }, {
      'save that': input => {
        input.onToolActivity?.({ state: 'started', id: 'tc-save' });
        input.onToolActivity?.({ state: 'finished', id: 'tc-save' });
        input.onWriteReceipts?.([receipt]);
      },
    });

    it('is not cut by Dan speaking over Jarvis, is never started twice and reports the stored result', async () => {
      const work = workHost();
      const pi = saving();
      const relay = await startRelay(storeFor('wk6'), pi.agent, undefined, { workControl: work.host });
      micOn(relay);
      await stageDraft(relay, 'wk6');
      await ask(relay, 'save', 'save that');
      await until(() => pi.ran.length === 1, 'save started');
      await speaks(relay, 'item_again', 'save that');
      relay.sendUpstream(completedToolResponse('call_again', VOICE_TOOL_ASK_JARVIS, { request: 'save that' }, 'resp_again'));
      await until(() => outputOf(relay, 'again') !== undefined, 'second save refused');
      expect(outputOf(relay, 'again')).toMatchObject({
        ok: false, outcome: 'duplicate_write_blocked', reason: 'save_already_in_flight', saved: false, doNotRetry: true,
      });
      expect(pi.ran).toEqual(['save that']);
      expect(pi.aborted('save that')).toBe(false);

      pi.finish('save that');
      await until(() => outputOf(relay, 'save') !== undefined, 'save reported');
      expect(outputOf(relay, 'save')).toMatchObject({ ok: true, outcome: 'ok', answer: 'Saved your reminder.', draftCommitOutcome: 'committed' });
      expect(pi.ran).toEqual(['save that']);
    });

    it('that Dan stops by name is reported as possibly stored and is never retried blindly', async () => {
      const work = workHost();
      const pi = saving();
      const relay = await startRelay(storeFor('wk7'), pi.agent, undefined, { workControl: work.host });
      micOn(relay);
      await stageDraft(relay, 'wk7');
      await ask(relay, 'save', 'save that');
      await until(() => pi.ran.length === 1, 'save started');
      await speaks(relay, 'item_cut', 'Hold on');
      expect(work.controls.get('wk7')!.stopWork({ callId: 'call_save' })).toBe(1);
      await until(() => outputOf(relay, 'save') !== undefined, 'stop reported');
      expect(outputOf(relay, 'save')).toMatchObject({ ok: false, status: 'interrupted_after_dispatch' });
      expect(outputOf(relay, 'save')).not.toHaveProperty('answer');

      await ask(relay, 'retry', 'save that');
      await until(() => outputOf(relay, 'retry') !== undefined, 'retry refused');
      expect(outputOf(relay, 'retry')).toMatchObject({ ok: false, outcome: 'duplicate_write_blocked', doNotRetry: true });
      expect(pi.ran).toEqual(['save that']);
    });
  });

  describe('a device stopping the one lookup it was told about', () => {
    const sent = (relay: Relay, type: string) => relay.received.filter(event => event.type === type);
    const running = (relay: Relay) => (sent(relay, 'jarvis.voice.work.active').at(-1)?.work ?? []) as Array<{ callId: string; responseId: string }>;
    const stop = (relay: Relay, frame: Record<string, unknown>) => relay.browser.send(JSON.stringify({ type: 'jarvis.voice.work.stop', ...frame }));
    const results = (relay: Relay) => sent(relay, 'jarvis.voice.work.stop.result');
    const result = (status: string, ids: Record<string, string>, reason?: string) =>
      ({ type: 'jarvis.voice.work.stop.result', status, ...ids, ...(reason ? { reason } : {}) });
    const audioCuts = (relay: Relay) => [
      ...relay.upstreamEvents.filter(event => ['response.cancel', 'conversation.item.truncate', 'output_audio_buffer.clear'].includes(event.type as string)),
      ...sent(relay, 'jarvis.voice.response.cancelled'),
    ];
    const named = (id: string) => ({ callId: `call_${id}`, responseId: `resp_call_${id}` });

    it('names each running lookup by the ids it was told and ends only that one, with no audio cut, no new answer and the other lookup intact', async () => {
      // No work host is registered: the wire stands on the call's own authenticated connection.
      const pi = lookups({ 'Weather in Aarhus?': 'Sunny.', 'Weather in Oslo?': 'Rain.' });
      const relay = await startRelay(storeFor('wk20'), pi.agent, undefined, { headers: windowsHeaders });
      micOn(relay);
      await ask(relay, 'one', 'Weather in Aarhus?');
      await until(() => pi.ran.length === 1 && running(relay).length === 1, 'first lookup running and announced');
      await ask(relay, 'two', 'Weather in Oslo?');
      await until(() => pi.ran.length === 2 && running(relay).length === 2, 'second lookup running and announced');
      expect(running(relay)).toEqual([named('one'), named('two')]);

      // Dan cutting the audio is not a lookup stop: both lookups are still running and no stop was asked.
      await speaks(relay, 'item_cut', 'Wait, one second');
      expect(running(relay)).toEqual([named('one'), named('two')]);
      expect(results(relay)).toEqual([]);

      stop(relay, named('one'));
      await until(() => results(relay).length === 1 && outputOf(relay, 'one') !== undefined, 'stop answered and reported');
      expect(results(relay)[0]).toEqual(result('stopped', named('one')));
      expect(outputOf(relay, 'one')).toMatchObject({ ok: false, status: 'interrupted_after_dispatch' });
      expect(pi.aborted('Weather in Aarhus?')).toBe(true);
      expect(pi.aborted('Weather in Oslo?')).toBe(false);
      expect(running(relay)).toEqual([named('two')]);
      expect(audioCuts(relay).filter(cut => cut.type !== 'jarvis.voice.response.cancelled')).toEqual([]);
      expect(creates(relay)).toHaveLength(0);

      // The other lookup finishes and is delivered whole. Dan spoke after it began, so its answer waits for a quiet moment.
      pi.finish('Weather in Oslo?');
      await until(() => outputOf(relay, 'two') !== undefined, 'second lookup delivered');
      expect(outputOf(relay, 'two')).toEqual({ ok: true, outcome: 'ok', answer: 'Rain.' });
      expect(running(relay)).toEqual([]);
      expect(creates(relay)).toHaveLength(0);

      // Naming that finished lookup drops the wait to speak it; naming either one again stops nothing.
      stop(relay, { callId: 'call_two' });
      stop(relay, named('one'));
      stop(relay, { callId: 'call_two' });
      await until(() => results(relay).length === 4, 'repeats answered');
      expect(results(relay).slice(1)).toEqual([
        result('stopped', { callId: 'call_two' }), result('not_running', named('one')), result('not_running', { callId: 'call_two' }),
      ]);
      expect(creates(relay)).toHaveLength(0);
      expect(pi.ran).toEqual(['Weather in Aarhus?', 'Weather in Oslo?']);
    });

    it('stops nothing for ids that are stale, mismatched or malformed, and takes neither owner nor conversation from the device', async () => {
      const pi = lookups({ 'Weather in Aarhus?': 'Sunny.' });
      const relay = await startRelay(storeFor('wk21'), pi.agent, undefined, { headers: windowsHeaders });
      micOn(relay);
      await ask(relay, 'one', 'Weather in Aarhus?');
      await until(() => pi.ran.length === 1 && running(relay).length === 1, 'lookup running and announced');

      stop(relay, { callId: 'call_one', responseId: 'resp_other' });
      stop(relay, { callId: 'call_unknown' });
      stop(relay, { callId: 'call_one', ownerId: crypto.randomUUID() });
      stop(relay, { callId: 'call_one', sessionId: conversationIdFor('wk21') });
      stop(relay, { callId: 'call_one', delegationId: 'call_one' });
      stop(relay, { responseId: 'resp_call_one' });
      stop(relay, {});
      stop(relay, { callId: '' });
      stop(relay, { callId: 7 });
      stop(relay, { callId: 'call one' });
      stop(relay, { callId: 'call_one', responseId: 7 });
      await until(() => results(relay).length === 11, 'every stop answered');
      expect(results(relay)).toEqual([
        result('not_running', { callId: 'call_one', responseId: 'resp_other' }),
        result('not_running', { callId: 'call_unknown' }),
        ...Array.from({ length: 9 }, () => result('rejected', {}, 'invalid')),
      ]);
      await settle(liveSockets);
      expect(pi.aborted('Weather in Aarhus?')).toBe(false);
      expect(running(relay)).toEqual([named('one')]);
      expect(outputOf(relay, 'one')).toBeUndefined();

      pi.finish('Weather in Aarhus?');
      await until(() => outputOf(relay, 'one') !== undefined, 'lookup delivered');
      expect(outputOf(relay, 'one')).toEqual({ ok: true, outcome: 'ok', answer: 'Sunny.' });
    });

    it('never runs two lookups from one response, so a stop naming one of those calls ends nothing and the running lookup is kept', async () => {
      const pi = lookups({ 'Weather in Oslo?': 'Rain.' });
      const relay = await startRelay(storeFor('wk22'), pi.agent, undefined, { headers: windowsHeaders });
      micOn(relay);
      await ask(relay, 'other', 'Weather in Oslo?');
      await until(() => pi.ran.length === 1 && running(relay).length === 1, 'lookup running and announced');

      await speaks(relay, 'item_pair', 'Weather in Aarhus and in Bergen');
      relay.sendUpstream({
        type: 'response.done',
        response: {
          id: 'resp_pair',
          status: 'completed',
          output: [
            { type: 'function_call', call_id: 'call_a', name: VOICE_TOOL_ASK_JARVIS, arguments: JSON.stringify({ request: 'Weather in Aarhus?' }) },
            { type: 'function_call', call_id: 'call_b', name: VOICE_TOOL_ASK_JARVIS, arguments: JSON.stringify({ request: 'Weather in Bergen?' }) },
          ],
        },
      });
      await until(() => outputOf(relay, 'a') !== undefined && outputOf(relay, 'b') !== undefined, 'pair refused');
      expect(outputOf(relay, 'a')).toMatchObject({ ok: false, status: 'refused_ambiguous' });
      expect(outputOf(relay, 'b')).toMatchObject({ ok: false, status: 'refused_ambiguous' });
      expect(pi.ran).toEqual(['Weather in Oslo?']);
      expect(running(relay)).toEqual([named('other')]);

      stop(relay, { callId: 'call_a', responseId: 'resp_pair' });
      await until(() => results(relay).length === 1, 'stop answered');
      expect(results(relay)[0]).toEqual(result('not_running', { callId: 'call_a', responseId: 'resp_pair' }));
      expect(pi.aborted('Weather in Oslo?')).toBe(false);
      pi.finish('Weather in Oslo?');
      await until(() => outputOf(relay, 'other') !== undefined, 'lookup delivered');
      expect(outputOf(relay, 'other')).toEqual({ ok: true, outcome: 'ok', answer: 'Rain.' });
    });

    it('lets a late stop of a finished lookup that waits to be spoken drop only that answer, and never ends a running or another finished lookup', async () => {
      const work = workHost();
      const pi = lookups({ 'Weather in Aarhus?': 'Sunny.', 'Weather in Oslo?': 'Rain.', 'Weather in Bergen?': 'Fog.' });
      const relay = await startRelay(storeFor('wk25'), pi.agent, undefined, { headers: windowsHeaders, workControl: work.host });
      micOn(relay);
      for (const [id, city] of [['one', 'Aarhus'], ['two', 'Oslo'], ['three', 'Bergen']] as const) {
        await ask(relay, id, `Weather in ${city}?`);
        await until(() => running(relay).length === ['one', 'two', 'three'].indexOf(id) + 1, `${id} running and announced`);
      }
      // Dan speaks over Jarvis, so the lookup that finishes first waits for a quiet moment instead of being spoken.
      await speaks(relay, 'item_cut', 'Wait, one second');
      pi.finish('Weather in Oslo?');
      await until(() => outputOf(relay, 'two') !== undefined, 'second lookup handed over');
      expect(running(relay)).toEqual([named('one'), named('three')]);
      const control = work.controls.get('wk25')!;
      expect(control.activeWork()).toEqual([target('one'), target('three'), target('two')]);

      // An id of the finished lookup joined with an id of running work names neither of them.
      const mixed = [
        { callId: 'call_two', responseId: 'resp_call_one' },
        { callId: 'call_one', responseId: 'resp_call_two' },
        { callId: 'call_three', responseId: 'resp_call_two' },
      ];
      for (const frame of mixed) stop(relay, frame);
      await until(() => results(relay).length === 3, 'mismatched stops answered');
      expect(results(relay)).toEqual(mixed.map(frame => result('not_running', frame)));
      expect(control.activeWork()).toEqual([target('one'), target('three'), target('two')]);
      expect(running(relay)).toEqual([named('one'), named('three')]);
      expect(pi.aborted('Weather in Aarhus?')).toBe(false);
      expect(pi.aborted('Weather in Bergen?')).toBe(false);

      // Its own id drops its wait to be spoken and nothing else; a repeat finds nothing.
      stop(relay, named('two'));
      stop(relay, named('two'));
      await until(() => results(relay).length === 5, 'own stops answered');
      expect(results(relay).slice(3)).toEqual([result('stopped', named('two')), result('not_running', named('two'))]);
      expect(control.activeWork()).toEqual([target('one'), target('three')]);
      expect(running(relay)).toEqual([named('one'), named('three')]);
      expect(pi.aborted('Weather in Aarhus?')).toBe(false);
      expect(pi.aborted('Weather in Bergen?')).toBe(false);
      expect(outputOf(relay, 'one')).toBeUndefined();
      expect(outputOf(relay, 'three')).toBeUndefined();
      expect(creates(relay)).toHaveLength(0);

      pi.finish('Weather in Aarhus?');
      pi.finish('Weather in Bergen?');
      await until(() => outputOf(relay, 'one') !== undefined && outputOf(relay, 'three') !== undefined, 'running lookups delivered whole');
      expect(outputOf(relay, 'one')).toEqual({ ok: true, outcome: 'ok', answer: 'Sunny.' });
      expect(outputOf(relay, 'three')).toEqual({ ok: true, outcome: 'ok', answer: 'Fog.' });
      expect(pi.ran).toEqual(['Weather in Aarhus?', 'Weather in Oslo?', 'Weather in Bergen?']);
    });

    it('cannot stop a lookup whose answer is already being spoken or was spoken: the stop is reported not running and the audio is not cut', async () => {
      const pi = lookups({ 'Weather in Oslo?': 'Rain.' });
      const relay = await startRelay(storeFor('wk26'), pi.agent, undefined, { headers: windowsHeaders });
      micOn(relay);
      await ask(relay, 'one', 'Weather in Oslo?');
      await until(() => pi.ran.length === 1 && running(relay).length === 1, 'lookup running and announced');
      pi.finish('Weather in Oslo?');
      await until(() => creates(relay).length === 1, 'answer being spoken');
      created(relay, 0, 'resp_resume');
      speakAudio(relay, 'resp_resume');
      expect(running(relay)).toEqual([]);

      // Its result is already in the conversation: only the audio can be cut, so the stop claims nothing.
      stop(relay, named('one'));
      stop(relay, { callId: 'call_one' });
      await until(() => results(relay).length === 2, 'stops answered');
      expect(results(relay)).toEqual([result('not_running', named('one')), result('not_running', { callId: 'call_one' })]);
      expect(audioCuts(relay)).toEqual([]);
      expect(creates(relay)).toHaveLength(1);
      finishReply(relay, 'resp_resume', 'Rain in Oslo.');
      await settle(liveSockets);
      stop(relay, named('one'));
      await until(() => results(relay).length === 3, 'late stop answered');
      expect(results(relay)[2]).toEqual(result('not_running', named('one')));
      expect(creates(relay)).toHaveLength(1);
      expect(pi.ran).toEqual(['Weather in Oslo?']);
    });

    it('answers on an iPhone call too, and an unsupported call closes on the frame and is never told of any lookup', async () => {
      const iphone = await startRelay(storeFor('wk23'), lookups({ 'Weather in Aarhus?': 'Sunny.' }).agent, undefined, {
        headers: { 'x-jarvis-voice-scope': 'iphone' },
      });
      stop(iphone, { callId: 'call_none' });
      await until(() => results(iphone).length === 1, 'iPhone stop answered');
      expect(results(iphone)[0]).toEqual(result('not_running', { callId: 'call_none' }));

      const pi = lookups({ 'Weather in Oslo?': 'Rain.' });
      const shared = await startRelay(storeFor('wk24'), pi.agent);
      micOn(shared);
      await ask(shared, 'one', 'Weather in Oslo?');
      await until(() => pi.ran.length === 1, 'lookup started');
      expect(sent(shared, 'jarvis.voice.work.active')).toEqual([]);
      const closed = new Promise<number>(resolve => shared.browser.once('close', code => resolve(code)));
      stop(shared, { callId: 'call_one' });
      expect(await closed).toBe(1008);
    });

    // Every frame the relay sends is checked by the shared schemas a device is built against, and so is every one this test sends.
    const onTheWire = (relay: Relay) => {
      const check = (type: string, schema: { parse: (value: unknown) => unknown }) => sent(relay, type).forEach(frame => schema.parse(frame));
      check('jarvis.voice.input_text.ready', voiceInputTextReadySchema);
      check('jarvis.voice.control.ready', voiceControlReadySchema);
      check('jarvis.voice.input_text.receipt', voiceInputTextReceiptSchema);
      check('jarvis.voice.reply.unavailable', voiceReplyUnavailableSchema);
      check('jarvis.voice.work.active', voiceWorkActiveSchema);
      check('jarvis.voice.work.stop.result', voiceWorkStopResultSchema);
    };

    it.each(['windows', 'iphone'] as const)('keeps one contract with a %s device in both directions, during speech and after a lookup, and tells no joins it cannot honour', async (scope) => {
      const pi = lookups({ 'Weather in Aarhus?': 'Sunny.' });
      const relay = await startRelay(storeFor(`wk30-${scope}`), pi.agent, undefined, { headers: { 'x-jarvis-voice-scope': scope } });
      const order = relay.received.map(event => event.type);
      const control = sent(relay, 'jarvis.voice.control.ready');
      // One capability frame follows the typed-input one. The relay has no steering consumer, so it never advertises joins.
      expect(control).toEqual([{ type: 'jarvis.voice.control.ready', workStop: true }]);
      expect(order.indexOf('jarvis.voice.control.ready')).toBe(order.indexOf('jarvis.voice.input_text.ready') + 1);
      expect(sent(relay, 'jarvis.voice.input_text.ready')).toEqual([
        { type: 'jarvis.voice.input_text.ready', maxChars: 4000, interruptResponse: true, acceptsMicrophoneSuspended: true },
      ]);
      const typedSchema = voiceInputTextSchemaFor(voiceControlReadySchema.parse(control[0]), { iphone: scope === 'iphone' });

      micOn(relay);
      await ask(relay, 'one', 'Weather in Aarhus?');
      await until(() => pi.ran.length === 1 && running(relay).length === 1, 'lookup running and announced');
      await speaks(relay, 'item_cut', 'Wait, one second');
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_playing' } });
      speakAudio(relay, 'resp_playing');
      await until(() => relay.received.some(e => e.type === 'jarvis.voice.response.started'), 'reply playing');

      // A typed Send over the playing reply is a frame the schema accepts; one naming an unadvertised join is neither valid nor honoured.
      const typedFrame = { type: 'jarvis.voice.input_text', clientMessageId: crypto.randomUUID(), text: 'And in Oslo?', microphoneSuspended: true };
      expect(typedSchema.safeParse(typedFrame).success).toBe(true);
      relay.browser.send(JSON.stringify(typedFrame));
      await until(() => sent(relay, 'jarvis.voice.input_text.receipt').length === 1, 'typed receipt');
      expect(sent(relay, 'jarvis.voice.input_text.receipt')[0]).toMatchObject({ clientMessageId: typedFrame.clientMessageId, status: 'accepted' });
      const joining = { ...typedFrame, clientMessageId: crypto.randomUUID(), joins: '1' };
      expect(typedSchema.safeParse(joining).success).toBe(false);
      relay.browser.send(JSON.stringify(joining));
      await until(() => sent(relay, 'jarvis.voice.input_text.receipt').length === 2, 'join receipt');
      expect(sent(relay, 'jarvis.voice.input_text.receipt')[1]).toEqual({
        type: 'jarvis.voice.input_text.receipt', clientMessageId: joining.clientMessageId, status: 'rejected', reason: 'invalid',
      });

      // The work frames: what the schema accepts, the relay answers by the ids; what it refuses is answered invalid with no ids.
      const stopFrame = { type: 'jarvis.voice.work.stop', ...named('one') };
      expect(voiceWorkStopSchema.safeParse(stopFrame).success).toBe(true);
      stop(relay, named('one'));
      await until(() => results(relay).length === 1, 'stop answered');
      expect(voiceWorkStopResultSchema.parse(results(relay)[0])).toEqual(result('stopped', named('one')));
      for (const frame of [
        { callId: 'call_one', responseId: 'resp_other' }, { callId: 'call_unknown' },
        { callId: 'call_one', ownerId: 'someone' }, { responseId: 'resp_call_one' }, { callId: 'call one' },
      ] as Array<Record<string, string>>) {
        const before = results(relay).length;
        const valid = voiceWorkStopSchema.safeParse({ type: 'jarvis.voice.work.stop', ...frame }).success;
        stop(relay, frame);
        await until(() => results(relay).length > before, 'stop answered');
        const answer = voiceWorkStopResultSchema.parse(results(relay).at(-1));
        expect(answer).toEqual(valid ? result('not_running', frame) : result('rejected', {}, 'invalid'));
      }
      expect(pi.aborted('Weather in Aarhus?')).toBe(true);
      onTheWire(relay);
    });

    it('offers no typed or work control before Home validation and keeps an ordinary call opened afterwards fully working', async () => {
      const home = await startRelay(storeFor('wk31'), lookups({}).agent, undefined, {
        headers: { ...windowsHeaders, 'x-jarvis-home-briefing': '1' },
      });
      for (const type of ['jarvis.voice.input_text.ready', 'jarvis.voice.control.ready', 'jarvis.voice.work.active']) {
        expect(sent(home, type)).toEqual([]);
      }
      const typedFrame = { type: 'jarvis.voice.input_text', clientMessageId: crypto.randomUUID(), text: 'Hello' };
      home.browser.send(JSON.stringify(typedFrame));
      await until(() => sent(home, 'jarvis.voice.input_text.receipt').length === 1, 'briefing receipt');
      expect(voiceInputTextReceiptSchema.parse(sent(home, 'jarvis.voice.input_text.receipt')[0])).toEqual({
        type: 'jarvis.voice.input_text.receipt', clientMessageId: typedFrame.clientMessageId, status: 'rejected', reason: 'unavailable',
      });
      // Before the first verified turn a Stop frame is still unsupported.
      const closed = new Promise<number>(resolve => home.browser.once('close', code => resolve(code)));
      stop(home, { callId: 'call_any' });
      expect(await closed).toBe(1008);
      expect(results(home)).toEqual([]);
      onTheWire(home);

      const pi = lookups({ 'Weather in Bergen?': 'Fog.' });
      const seen: ConversationAgentInput[] = [];
      const recording: PiVoiceAgent = { async *stream(input, instructions, signal) { seen.push(input); yield* pi.agent.stream(input, instructions, signal); } };
      const later = await startRelay(storeFor('wk32'), recording, undefined, { headers: windowsHeaders });
      expect(sent(later, 'jarvis.voice.control.ready')).toEqual([{ type: 'jarvis.voice.control.ready', workStop: true }]);
      micOn(later);
      await ask(later, 'later', 'Weather in Bergen?');
      await until(() => pi.ran.length === 1 && running(later).length === 1, 'later lookup running and announced');
      pi.finish('Weather in Bergen?');
      await until(() => outputOf(later, 'later') !== undefined, 'later lookup delivered');
      expect(outputOf(later, 'later')).toEqual({ ok: true, outcome: 'ok', answer: 'Fog.' });
      expect(await types(later, 'And in Oslo?')).toMatchObject({ status: 'accepted' });
      // The ordinary call is the handoff for continued typing: nothing of the briefing's selection reaches its turns.
      expect(seen.map(input => input.homeBriefing)).toEqual([undefined]);
      onTheWire(later);
    });
  });

  // Joined with the stop view each owner message pins (core/work-context) and the execution boundary's job validity.
  describe('joined with the stop each owner message means', () => {
    type Stored = { id: string; role: string; text: string };
    /** Message ids are decimal numbers here, as the database's are, so the work context can order and pin them. */
    const numberedStore = (sessionId: string, writes: Stored[]) => {
      const inner = storeFor(sessionId);
      let next = 8_000;
      return {
        ...inner,
        addMessage: async (input: Parameters<ConversationStore['addMessage']>[0]) => {
          const stored = (await inner.addMessage(input))!;
          const message = { ...stored, id: String(next += 1) };
          writes.push({ id: message.id, role: message.role, text: message.text });
          return message;
        },
      } as unknown as ConversationStore;
    };
    const motion = (motionId: string) => ({ workspaceSessionId: 'ws-1', tabId: 'tab-1', motionId });

    it('pins the stop in view once, when each spoken and typed owner message is first stored and before dispatch, so a later message or stop never attaches to an earlier lookup', async () => {
      const writes: Stored[] = [];
      const work = workHost();
      const live: { relay?: Relay } = {};
      const resolved: Array<{ messageId: string; stop: RequestedStop }> = [];
      const pi = lookups({ 'Read the passage': 'The passage says hello.' }, {
        'Read the passage': input => {
          resolved.push({
            messageId: input.messageId,
            stop: live.relay!.app.workContext.stopForRequest(live.relay!.owner, input.messageId, { mayStopItself: true }),
          });
        },
      });
      const relay = await startRelay(numberedStore('wk10', writes), pi.agent, undefined, { headers: windowsHeaders, workControl: work.host });
      live.relay = relay;
      const context = relay.app.workContext;
      const pinned: Array<{ id: string; dispatched: number }> = [];
      const noteRequest = context.noteRequest.bind(context);
      vi.spyOn(context, 'noteRequest').mockImplementation((owner, id, view) => {
        pinned.push({ id, dispatched: pi.ran.length });
        return noteRequest(owner, id, view);
      });

      micOn(relay);
      await ask(relay, 'read', 'Read the passage');
      await until(() => pi.ran.length === 1, 'lookup started');
      const first = writes[0]!.id;
      expect(writes).toMatchObject([{ role: 'dan', text: 'Read the passage' }]);
      expect(pinned).toEqual([{ id: first, dispatched: 0 }]);

      // A stop lands after the request began, Dan types something unrelated, and a stop his own typed turn made follows.
      context.recordScrollStop(relay.owner, { motion: motion('m1'), stopId: 'stop-1' });
      expect(await types(relay, 'And in Tokyo?')).toMatchObject({ status: 'accepted' });
      const second = writes.find(write => write.text === 'And in Tokyo?')!.id;
      expect(pinned).toEqual([{ id: first, dispatched: 0 }, { id: second, dispatched: 1 }]);
      context.recordScrollStop(relay.owner, {
        motion: motion('m2'), stopId: 'stop-2', sessionId: 'wk10', channel: 'voice', revision: second, chainId: second,
      });
      created(relay, 0, 'resp_typed');
      speakAudio(relay, 'resp_typed');
      finishReply(relay, 'resp_typed', 'It is 9 p.m. there.');

      pi.finish('Read the passage');
      await until(() => outputOf(relay, 'read') !== undefined, 'lookup answered');
      await until(() => creates(relay).length === 2, 'lookup result spoken');
      reply(relay, 1, 'resp_resume', 'The passage says hello.');
      await settle(liveSockets);

      // The lookup, resolving its stop at tool time, finds none: neither stop was in view when its own message was stored.
      expect(resolved).toEqual([{ messageId: first, stop: { kind: 'none' } }]);
      expect(context.stopForRequest(relay.owner, first, { mayStopItself: false })).toEqual({ kind: 'none' });
      expect(context.stopForRequest(relay.owner, second, { mayStopItself: true })).toMatchObject({ kind: 'stop', entry: { stopId: 'stop-2' } });
      // Writing, resuming and speaking the first message again never pinned it, or any message, a second time.
      expect(pinned).toHaveLength(2);
      expect(writes.filter(write => write.role === 'dan')).toHaveLength(2);
      expect(pi.ran).toEqual(['Read the passage']);
    });

    it.each(['spoken', 'typed'] as const)('cuts a playing reply by %s input as audio only: the lookup keeps running and its late result is handed over once and spoken as its own response', async (how) => {
      const work = workHost();
      const sessionId = `wk11-${how}`;
      const pi = lookups({ 'Check the gauge': 'The gauge is at 42 percent.' });
      const relay = await startRelay(storeFor(sessionId), pi.agent, undefined, { headers: windowsHeaders, workControl: work.host });
      micOn(relay);
      await ask(relay, 'gauge', 'Check the gauge');
      await until(() => pi.ran.length === 1, 'lookup started');
      await speaks(relay, 'item_time', 'What time is it');
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_playing' } });
      speakAudio(relay, 'resp_playing');
      await until(() => relay.received.some(e => e.type === 'jarvis.voice.response.started'), 'reply playing');

      // The client's response ids are the relay's own, one per spoken response.
      const playingId = relay.received.find(e => e.type === 'jarvis.voice.audio.delta')?.responseId as string;
      expect(playingId).toMatch(/^voice_/);
      if (how === 'spoken') await speaks(relay, 'item_cut', 'Actually, never mind');
      else expect(await types(relay, 'Actually, never mind')).toMatchObject({ status: 'accepted' });
      // The client is told to stop playing that one response. Nothing is asked of the lookup, and a late frame of the cut reply is dropped.
      expect(relay.received.filter(e => e.type === 'jarvis.voice.response.cancelled').map(e => e.responseId)).toEqual([playingId]);
      expect(relay.upstreamEvents.some(e => e.type === 'response.cancel')).toBe(true);
      expect(pi.aborted('Check the gauge')).toBe(false);
      expect(work.controls.get(sessionId)!.activeWork()).toEqual([target('gauge')]);
      const before = relay.received.length;
      speakAudio(relay, 'resp_playing');
      relay.sendUpstream({ type: 'response.done', response: { id: 'resp_playing', status: 'cancelled' } });
      await settle(liveSockets);
      expect(relay.received.slice(before)).toEqual([]);

      const resumeIndex = how === 'typed' ? 1 : 0;
      if (how === 'typed') {
        await until(() => creates(relay).length === 1, 'typed reply created after the cut response ended');
        created(relay, 0, 'resp_cut');
      } else {
        relay.sendUpstream({ type: 'response.created', response: { id: 'resp_cut' } });
      }
      speakAudio(relay, 'resp_cut');
      pi.finish('Check the gauge');
      await until(() => outputOf(relay, 'gauge') !== undefined, 'lookup result handed over');
      expect(outputOf(relay, 'gauge')).toEqual({ ok: true, outcome: 'ok', answer: 'The gauge is at 42 percent.' });
      finishReply(relay, 'resp_cut', 'Okay.');
      await until(() => creates(relay).length === resumeIndex + 1, 'lookup result spoken after the newer reply');
      reply(relay, resumeIndex, 'resp_gauge', 'The gauge is at 42 percent.');
      // A repeat of the finished call neither runs the lookup again nor hands over a second result.
      relay.sendUpstream(completedToolResponse('call_gauge', VOICE_TOOL_ASK_JARVIS, { request: 'Check the gauge' }, 'resp_duplicate'));
      await settle(liveSockets);

      const audioIds = relay.received.filter(e => e.type === 'jarvis.voice.audio.delta').map(e => e.responseId);
      expect(audioIds).toHaveLength(3);
      expect(new Set(audioIds).size).toBe(3);
      expect(audioIds[0]).toBe(playingId);
      expect(functionOutputs(relay.upstreamEvents).filter(o => o.callId === 'call_gauge')).toHaveLength(1);
      expect(creates(relay)).toHaveLength(resumeIndex + 1);
      expect(pi.ran).toEqual(['Check the gauge']);
      expect(work.controls.get(sessionId)!.activeWork()).toEqual([]);
    });

    it('stops only the scroll Dan named, confirmed by the app, while the lookup an audio cut left running finishes and is told once', async () => {
      const writes: Stored[] = [];
      const work = workHost();
      const pi = lookups({ 'Who organized the meeting?': 'Anders Berg organized it.' });
      const relay = await startRelay(numberedStore('wk12', writes), pi.agent, undefined, { headers: windowsHeaders, workControl: work.host });
      const owner = relay.owner;
      const lease = crypto.randomUUID();
      const tabId = `web-${crypto.randomUUID()}`;
      const grant = crypto.randomUUID();
      const connection = relay.broker.connect(owner, () => true, false, lease);
      relay.broker.updateSnapshot(owner, connection.sessionId, {
        device: { kind: 'desktop' }, windows: [{ viewId: tabId, title: 'Forecast' }], contextPanelOpen: true,
      } as WorkspaceSnapshot, lease);
      const frames: WindowsBrowserFrame[] = [];
      relay.broker.windowsBrowser.connect(owner, connection.sessionId, (frame) => {
        if (frame.kind === 'cancel') return true;
        frames.push(frame);
        // The app confirms each command, as the real client does.
        setImmediate(() => relay.broker.windowsBrowser.receipt(owner, connection.sessionId, frame.id, frame.tabId, true,
          { acted: true, action: 'scroll', scrollState: frame.kind === 'act' && frame.input.mode === 'stop' ? 'stopped' : 'running' }));
        return true;
      });
      const origin: WindowsTurnOrigin = { ownerId: owner, clientId: lease, surface: 'browser', tabId, grant };
      relay.broker.recordWindowsBrowserSnapshot(origin, tabId, { supportsContinuousScroll: true, snapshotId: 'snap-stop', url: 'https://www.dr.dk/' });
      await relay.broker.requestWindowsBrowser(origin, {
        kind: 'act', tabId,
        input: { tabId, snapshotId: 'snap-stop', elementIndex: 0, action: 'scroll', direction: 'down', mode: 'continuous' },
      }, new AbortController().signal);
      const stopFrames = () => frames.filter(frame => frame.kind === 'act' && frame.input.mode === 'stop');

      micOn(relay);
      await ask(relay, 'meeting', 'Who organized the meeting?');
      await until(() => pi.ran.length === 1, 'lookup started');
      await speaks(relay, 'item_cut', 'Stop scrolling');

      // The targeted stop is the core operation for the scroll Dan named; the relay offers no wire command for it and the audio cut did not make it.
      // Core's stop needs the app's own browser tool and owner; the offline relay app registers neither, so a thin server stands in for both.
      const server = Object.create(relay.app, {
        ownerObjectId: { value: owner },
        jarvisTools: { value: { get: (name: string) => name === 'browser_do' ? { name, reflexSafe: true, execute: async () => undefined } : undefined } },
      });
      const request = {
        principal: { objectId: owner }, routeOptions: { url: '/voice/relay' }, compileValidationSchema: () => () => true,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, server, requireSharedScreenContext: true,
        sharedScreenContext: { screenDescription: 'The owner shared the tab.', windowsTab: { id: tabId, grant } },
      } as unknown as FastifyRequest;
      const classifier: ReflexClassifier = {
        classify: async (_text, targets) => ({
          addressed: true, intent: 'action', confidence: 0.96, needsConfirmation: false, wholeRequest: true,
          target: targets.find(({ choice }) => choice === 'browser_shared_scroll_stop') ?? null,
        }),
      };
      const named = activeScrollMotion(request, origin)!;
      expect(named).toMatchObject({ tabId });
      expect(stopFrames()).toHaveLength(0);
      const turnId = crypto.randomUUID();
      const turn = { text: 'Stop scrolling', origin, turnId, signal: new AbortController().signal, expectedMotion: named };
      expect(await stopSharedScrollForTurn(request, classifier, turn)).toMatchObject({ status: 'stopped' });
      expect(await stopSharedScrollForTurn(request, classifier, turn)).toMatchObject({ status: 'stopped', replayed: true });
      expect(stopFrames()).toHaveLength(1);
      expect(relay.app.workContext.entries(owner)).toMatchObject([{ kind: 'scroll_stop', motion: named }]);

      // Only the scroll ended: the lookup was not aborted, asked again or cancelled upstream, and still answers once.
      expect(pi.aborted('Who organized the meeting?')).toBe(false);
      expect(work.controls.get('wk12')!.activeWork()).toEqual([target('meeting')]);
      expect(functionOutputs(relay.upstreamEvents)).toEqual([]);
      pi.finish('Who organized the meeting?');
      await until(() => outputOf(relay, 'meeting') !== undefined, 'lookup answered');
      expect(outputOf(relay, 'meeting')).toEqual({ ok: true, outcome: 'ok', answer: 'Anders Berg organized it.' });
      expect(pi.ran).toEqual(['Who organized the meeting?']);
      // The stop landed after the lookup's own message was stored, so it is not the one that message means.
      expect(relay.app.workContext.stopForRequest(owner, writes[0]!.id, { mayStopItself: true })).toEqual({ kind: 'none' });
    });

    // The view is taken when the request is accepted, before its first write is queued, and bound to the message that write stores.
    // A stop landing while that write is still pending is therefore never the stop the message means; a later request sees it.
    it.each([
      { how: 'spoken', inView: true },
      { how: 'spoken', inView: false },
      { how: 'typed', inView: true },
      { how: 'typed', inView: false },
    ] as const)('binds a $how request to the stop it began with (one in view: $inView) when another stop lands while its own message is being written', async ({ how, inView }) => {
      const writes: Stored[] = [];
      const hold: { gate?: Promise<void>; started: number } = { started: 0 };
      const inner = numberedStore(`wk13-${how}-${inView}`, writes);
      const store = {
        ...inner,
        addMessage: async (input: Parameters<ConversationStore['addMessage']>[0]) => {
          if (input.role === 'dan') {
            hold.started += 1;
            await hold.gate;
          }
          return inner.addMessage(input);
        },
      } as unknown as ConversationStore;
      const relay = await startRelay(store, { async *stream() { yield 'Okay.'; } }, undefined, { headers: windowsHeaders });
      const context = relay.app.workContext;
      const owner = relay.owner;
      const noteRequest = vi.spyOn(context, 'noteRequest');
      micOn(relay);
      if (inView) context.recordScrollStop(owner, { motion: motion('m1'), stopId: 'stop-1' });
      let release!: () => void;
      hold.gate = new Promise<void>(resolve => { release = resolve; });

      const typedReceipt = how === 'typed' ? types(relay, 'First request') : undefined;
      if (how === 'spoken') {
        relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_first' });
        await relay.commitTurn('item_first');
        relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'First request' });
      }
      await until(() => hold.started === 1, 'first write started');
      expect(writes).toEqual([]);
      expect(noteRequest).not.toHaveBeenCalled();
      // An unrelated stop lands during that write.
      context.recordScrollStop(owner, { motion: motion('m2'), stopId: 'stop-2' });
      release();
      delete hold.gate;
      if (typedReceipt) expect(await typedReceipt).toMatchObject({ status: 'accepted' });
      await until(() => writes.length === 1, 'first message stored');
      const first = writes[0]!.id;
      expect(noteRequest).toHaveBeenCalledTimes(1);
      expect(noteRequest.mock.calls[0]![1]).toBe(first);
      expect(noteRequest.mock.results[0]!.value).toBe('pinned');

      // The reply ends, then Dan asks again: a fresh request, whose view holds the later stop.
      if (how === 'typed') await until(() => creates(relay).length === 1, 'typed reply created');
      relay.sendUpstream({ type: 'response.created', response: { id: 'resp_first' } });
      speakAudio(relay, 'resp_first');
      finishReply(relay, 'resp_first', 'Okay.');
      await settle(liveSockets);
      if (how === 'spoken') await speaks(relay, 'item_second', 'Second request');
      else expect(await types(relay, 'Second request')).toMatchObject({ status: 'accepted' });
      const second = writes.find(write => write.text === 'Second request')!.id;
      expect(noteRequest.mock.calls.map(call => call[1])).toEqual([first, second]);
      expect(noteRequest.mock.results.map(result => result.value)).toEqual(['pinned', 'pinned']);

      expect(context.stopForRequest(owner, first, { mayStopItself: false })).toEqual(
        inView ? { kind: 'stop', entry: expect.objectContaining({ stopId: 'stop-1' }) } : { kind: 'none' },
      );
      expect(context.stopForRequest(owner, first, { mayStopItself: true })).toEqual(inView ? { kind: 'moved' } : { kind: 'none' });
      expect(context.stopForRequest(owner, second, { mayStopItself: false })).toEqual({
        kind: 'stop', entry: expect.objectContaining({ stopId: 'stop-2' }),
      });
    });
  });

  // The scroll Dan was looking at when he began to speak or his typed Send was accepted travels with that request, read once. The
  // fast path can then refuse to stop a newer scroll for words said about an earlier one; this relay only captures and hands it on.
  describe('the scroll in view when a request begins', () => {
    /** A Windows call bound to a shared tab whose app confirms every scroll command, as the real client does. */
    const sharedTab = async (relay: Relay) => {
      /** Every frame the app was sent, so a test can tell a stop that reached it from one that was refused first. */
      const frames: WindowsBrowserFrame[] = [];
      const owner = relay.owner;
      const lease = crypto.randomUUID();
      const tabId = `web-${crypto.randomUUID()}`;
      const grant = crypto.randomUUID();
      const connection = relay.broker.connect(owner, () => true, false, lease);
      relay.broker.updateSnapshot(owner, connection.sessionId, {
        device: { kind: 'desktop' }, windows: [{ viewId: tabId, title: 'Forecast' }], contextPanelOpen: true,
      } as WorkspaceSnapshot, lease);
      const disconnect = relay.broker.windowsBrowser.connect(owner, connection.sessionId, (frame) => {
        if (frame.kind === 'cancel') return true;
        frames.push(frame);
        setImmediate(() => relay.broker.windowsBrowser.receipt(owner, connection.sessionId, frame.id, frame.tabId, true,
          { acted: true, action: 'scroll', scrollState: frame.kind === 'act' && frame.input.mode === 'stop' ? 'stopped' : 'running' }));
        return true;
      });
      const origin: WindowsTurnOrigin = { ownerId: owner, clientId: lease, surface: 'browser', tabId, grant };
      micOn(relay);
      relay.browser.send(JSON.stringify({
        type: 'jarvis.voice.input_audio.append', audio: 'AAE=',
        windowsOrigin: { sessionId: connection.sessionId, surface: 'browser', tabId }, windowsTabGrant: grant,
      }));
      await until(() => relay.upstreamEvents.some(e => e.type === 'input_audio_buffer.append'), 'call bound to the shared tab');
      let pages = 0;
      const act = async (mode: 'continuous' | 'stop') => {
        const snapshotId = `snap-${pages += 1}`;
        relay.broker.recordWindowsBrowserSnapshot(origin, tabId, { supportsContinuousScroll: true, snapshotId, url: 'https://www.dr.dk/' });
        await relay.broker.requestWindowsBrowser(origin, {
          kind: 'act', tabId,
          input: { tabId, snapshotId, elementIndex: 0, action: 'scroll', ...(mode === 'continuous' ? { direction: 'down' as const } : {}), mode },
        }, new AbortController().signal);
      };
      const running = () => relay.broker.windowsBrowserScrollState(origin, tabId);
      return {
        disconnect,
        frames,
        running,
        /** Reads the page, so the broker holds scroll state for the tab without anything scrolling. */
        read: () => relay.broker.recordWindowsBrowserSnapshot(origin, tabId, { supportsContinuousScroll: true, snapshotId: `snap-${pages += 1}`, url: 'https://www.dr.dk/' }),
        /** Starts a continuous scroll and returns the motion the broker names for it. */
        start: async () => { await act('continuous'); return running()!.motion!; },
        stop: async () => { await act('stop'); expect(running()!.continuousScrollActive).toBe(false); },
      };
    };
    const cueOf = (callId: string) => executorHook.seen.find(request => request.callId === callId)?.expectedMotion;
    /** A Decision that picks the shared-tab stop only when the test lets it, so a scroll can change while the words are being classified. */
    const gatedStop = () => {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let classified = 0;
      const classifier: ReflexClassifier = {
        classify: async (_text, targets) => {
          classified += 1;
          await gate;
          return { addressed: true, intent: 'action', confidence: 0.98, needsConfirmation: false, wholeRequest: true, completeCommand: true,
            target: targets.find(({ choice }) => choice === 'browser_shared_scroll_stop') ?? null };
        },
      };
      return { classifier, release, classifying: () => classified };
    };
    /** The browser tool the shared-tab stop is built from; the stop never reaches its agent, so the agent has nothing to decide. */
    const browserTools = () => ({
      toolCallStore: { record: async () => undefined } as unknown as ToolCallStore,
      modules: [createBrowserAgentModule(createBrowserAgent(
        { decide: async () => ({ operation: 'scroll_stop', confidence: 0.96, completesGoal: true }) },
        { generateText: async () => null, verifyCompletion: async () => ({ status: 'not_complete' as const }) },
      ))],
    });
    const stopWords = async (relay: Relay) => {
      await speaks(relay, 'item_stop', 'Stop scrolling');
      relay.sendUpstream(completedToolResponse('call_stop', VOICE_TOOL_CONTROL_WINDOWS, { request: 'Stop scrolling' }));
    };

    it('names the scroll running when Dan began to speak, never one that started while his words were still being transcribed, and keeps running siblings', async () => {
      const pi = lookups({ 'Who organized the meeting?': 'Anders Berg organized it.', 'Where is the budget?': 'In the shared folder.' });
      const relay = await startRelay(storeFor('wk20'), pi.agent, undefined, { headers: windowsHeaders });
      const tab = await sharedTab(relay);
      const first = await tab.start();

      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_first' });
      // The scroll Dan was watching ends and another begins before his words are final and the model calls its tool.
      await tab.stop();
      const second = await tab.start();
      expect(second.motionId).not.toBe(first.motionId);
      await relay.commitTurn('item_first');
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Who organized the meeting?' });
      relay.sendUpstream(completedToolResponse('call_first', VOICE_TOOL_ASK_JARVIS, { request: 'Who organized the meeting?' }));
      await until(() => pi.ran.length === 1, 'first lookup started');
      expect(cueOf('call_first')).toEqual(first);

      // The next request began while the newer scroll ran, so it names that one; the earlier lookup is untouched.
      await ask(relay, 'second', 'Where is the budget?');
      await until(() => pi.ran.length === 2, 'second lookup started');
      expect(cueOf('call_second')).toEqual(second);
      expect(pi.aborted('Who organized the meeting?')).toBe(false);
      expect(pi.aborted('Where is the budget?')).toBe(false);
    });

    it('reads nothing scrolling as null, and a tab or connection it cannot read as absent, never one for the other', async () => {
      const pi = lookups({ 'First question': 'One.', 'Second question': 'Two.', 'Third question': 'Three.' });
      const relay = await startRelay(storeFor('wk21'), pi.agent, undefined, { headers: windowsHeaders });
      const tab = await sharedTab(relay);

      // The broker holds no scroll record for the tab yet, so it cannot say nothing scrolls.
      await ask(relay, 'unread', 'First question');
      await until(() => pi.ran.length === 1, 'first lookup started');
      expect(executorHook.seen.find(request => request.callId === 'call_unread')).not.toHaveProperty('expectedMotion');

      tab.read();
      await ask(relay, 'idle', 'Second question');
      await until(() => pi.ran.length === 2, 'second lookup started');
      expect(executorHook.seen.find(request => request.callId === 'call_idle')).toHaveProperty('expectedMotion', null);

      tab.disconnect();
      await ask(relay, 'cut', 'Third question');
      await until(() => pi.ran.length === 3, 'third lookup started');
      expect(executorHook.seen.find(request => request.callId === 'call_cut')).not.toHaveProperty('expectedMotion');
    });

    it('captures a typed Send at acceptance, so a scroll that begins before its lookup runs is not the one it means', async () => {
      const pi = lookups({ 'Check the forecast': 'Rain.' });
      const relay = await startRelay(storeFor('wk22'), pi.agent, undefined, { headers: windowsHeaders });
      const tab = await sharedTab(relay);
      const earlier = await tab.start();

      expect(await types(relay, 'Check the forecast')).toMatchObject({ status: 'accepted' });
      await tab.stop();
      const later = await tab.start();
      expect(later.motionId).not.toBe(earlier.motionId);
      created(relay, 0, 'resp_typed');
      relay.sendUpstream(completedToolResponse('call_typed', VOICE_TOOL_ASK_JARVIS, { request: 'Check the forecast' }, 'resp_typed'));
      await until(() => pi.ran.length === 1, 'typed lookup started');

      expect(cueOf('call_typed')).toEqual(earlier);
    });

    it('hands an iPhone request no cue, since nothing there can scroll a shared tab', async () => {
      const pi = lookups({ 'What is on my agenda today?': 'Nothing.' });
      const relay = await startRelay(storeFor('wk23'), pi.agent, undefined, { headers: { 'x-jarvis-voice-scope': 'iphone' } });
      micOn(relay);
      await ask(relay, 'agenda');
      await until(() => pi.ran.length === 1, 'lookup started');

      expect(executorHook.seen.find(request => request.callId === 'call_agenda')).not.toHaveProperty('expectedMotion');
    });

    it('keeps the first cue when the provider repeats speech_started for the same utterance', async () => {
      const pi = lookups({});
      const relay = await startRelay(storeFor('wk24'), pi.agent, undefined, { headers: windowsHeaders });
      const tab = await sharedTab(relay);
      const first = await tab.start();

      relay.sendUpstream({ type: 'input_audio_buffer.speech_started' });
      await tab.stop();
      const second = await tab.start();
      expect(second.motionId).not.toBe(first.motionId);
      // The provider names the item only now, in a second callback for the same utterance: it joins the open group.
      relay.sendUpstream({ type: 'input_audio_buffer.speech_started', item_id: 'item_dup' });
      await relay.commitTurn('item_dup');
      relay.sendMai({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Stop scrolling' });
      relay.sendUpstream(completedToolResponse('call_dup', VOICE_TOOL_CONTROL_WINDOWS, { request: 'Stop scrolling' }));
      await until(() => executorHook.seen.some(request => request.callId === 'call_dup'), 'tool reached the executor');

      expect(cueOf('call_dup')).toEqual(first);
    });

    describe('a stop Dan said about one scroll while another may start', () => {
      const lookupText = 'Who organized the meeting?';
      const survives = async (relay: Relay, pi: ReturnType<typeof lookups>, tab: Awaited<ReturnType<typeof sharedTab>>, second: unknown) => {
        // Nothing was stopped: the app was sent nothing further, the newer scroll still runs and the lookup is untouched.
        expect(tab.running()).toMatchObject({ continuousScrollActive: true, motion: second });
        expect(pi.aborted(lookupText)).toBe(false);
        pi.finish(lookupText);
        await until(() => outputOf(relay, 'lookup') !== undefined, 'lookup result handed over');
        expect(outputOf(relay, 'lookup')).toEqual({ ok: true, outcome: 'ok', answer: 'Anders Berg organized it.' });
      };

      it('leaves a newer scroll and an unrelated lookup alone when the scroll Dan meant ended and another began while his words were classified', async () => {
        const pi = lookups({ [lookupText]: 'Anders Berg organized it.' });
        const decision = gatedStop();
        const relay = await startRelay(storeFor('wk25'), pi.agent, undefined, { headers: windowsHeaders, reflexClassifier: decision.classifier, ...browserTools() });
        const tab = await sharedTab(relay);
        const first = await tab.start();
        await ask(relay, 'lookup', lookupText);
        await until(() => pi.ran.length === 1, 'lookup started');

        await stopWords(relay);
        await until(() => decision.classifying() === 1, 'stop being classified');
        expect(cueOf('call_stop')).toEqual(first);
        await tab.stop();
        const second = await tab.start();
        expect(second.motionId).not.toBe(first.motionId);
        const sent = tab.frames.length;

        decision.release();
        await until(() => outputOf(relay, 'stop') !== undefined, 'stop answered');
        expect(outputOf(relay, 'stop')).toMatchObject({ ok: false, status: expect.any(String), message: expect.stringContaining('a newer one is running') });
        expect(tab.frames).toHaveLength(sent);
        await survives(relay, pi, tab, second);
      });

      it('leaves a scroll that began after Dan spoke while nothing scrolled alone, and the lookup too', async () => {
        const pi = lookups({ [lookupText]: 'Anders Berg organized it.' });
        const decision = gatedStop();
        const relay = await startRelay(storeFor('wk26'), pi.agent, undefined, { headers: windowsHeaders, reflexClassifier: decision.classifier, ...browserTools() });
        const tab = await sharedTab(relay);
        tab.read();
        await ask(relay, 'lookup', lookupText);
        await until(() => pi.ran.length === 1, 'lookup started');

        await stopWords(relay);
        await until(() => decision.classifying() === 1, 'stop being classified');
        expect(executorHook.seen.find(request => request.callId === 'call_stop')).toHaveProperty('expectedMotion', null);
        const second = await tab.start();
        const sent = tab.frames.length;

        decision.release();
        await until(() => outputOf(relay, 'stop') !== undefined, 'stop answered');
        expect(outputOf(relay, 'stop')).toMatchObject({ ok: false, message: expect.stringContaining('a newer one is running') });
        expect(tab.frames).toHaveLength(sent);
        await survives(relay, pi, tab, second);
      });

      it('stops the scroll Dan meant when it is still the one running, and only the app confirming it says so', async () => {
        const pi = lookups({ [lookupText]: 'Anders Berg organized it.' });
        const decision = gatedStop();
        const relay = await startRelay(storeFor('wk27'), pi.agent, undefined, { headers: windowsHeaders, reflexClassifier: decision.classifier, ...browserTools() });
        const tab = await sharedTab(relay);
        const first = await tab.start();
        await ask(relay, 'lookup', lookupText);
        await until(() => pi.ran.length === 1, 'lookup started');

        await stopWords(relay);
        await until(() => decision.classifying() === 1, 'stop being classified');
        const sent = tab.frames.length;
        decision.release();
        await until(() => outputOf(relay, 'stop') !== undefined, 'stop answered');

        expect(cueOf('call_stop')).toEqual(first);
        expect(outputOf(relay, 'stop')).toMatchObject({ ok: true, status: 'completed' });
        expect(tab.frames.slice(sent).map(frame => frame.kind === 'act' ? frame.input.mode : frame.kind)).toEqual(['stop']);
        expect(tab.running()).toMatchObject({ continuousScrollActive: false });
        expect(pi.aborted(lookupText)).toBe(false);
      });
    });
  });
});
