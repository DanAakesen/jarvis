import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { BackgroundJobEvent, JarvisActivityEvent, JarvisVoiceWakeEvent } from '@jarvis/contracts';
import { ToolFailure, ToolRefusal } from './tool-registry.js';
import { assertWindowsActionsAllowed, windowsActionsBlockedTurn } from './windows-origin.js';

/** The one refusal every PC tool gives when nothing on the PC is connected. */
export const pcNotOpen = 'Jarvis is not open on the PC.';
export const pcPaused = 'Jarvis control is paused on the PC. Resume it in the Jarvis app to act on the PC.';
// Transport failures reach Dan through the tool result; an untyped Error would only ever show as "Tool execution failed".
export const pcDisconnected = 'The PC disconnected before it answered; the action may not have happened.';
export const pcCommandFailed = 'The PC could not complete that command.';
export const pcTimedOut = 'The PC did not answer in time; the action may not have happened.';
export const pcUnreadable = 'The PC answered in a way Jarvis could not read; the action may not have happened.';
export const pcReplaced = 'The PC connection changed during this action, so Jarvis stopped it. Earlier steps may have happened.';
/** The texts above that say "may not have happened": the PC may have acted, so they are shown without "Not done." in front. */
export const mayHaveHappened = { outcomeUnknown: true } as const;

/** A deadline that ran out is a failure Dan should hear about; a caller that went away needs no answer. */
export function pcCancellation(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error && reason.name === 'TimeoutError' ? new ToolFailure(pcTimedOut, mayHaveHappened) : new Error('PC command was cancelled');
}

/** What the desktop app says it serves. A command goes to the app only when its group is advertised. */
export const pcCapabilityGroups = {
  apps: ['open_app', 'close_app', 'open_folder', 'open_file', 'focus_window'],
  media: ['media'],
  clipboard: ['clipboard_read', 'clipboard_write'],
  windows: [
    'active_window', 'previous_window', 'uia_snapshot', 'uia_act', 'window_capture', 'window_text', 'click_point',
    'scroll_point',
  ],
  chrome: ['open_url', 'browser_tabs', 'browser_snapshot', 'browser_act'],
} as const;
export type PcCapability = keyof typeof pcCapabilityGroups;
const capabilityNames = Object.keys(pcCapabilityGroups) as PcCapability[];

export interface DesktopPcStatusInput {
  controlPaused: boolean;
  wakeWord: boolean;
  capabilities: PcCapability[];
  appVersion?: string;
  chromeExtensionVersion?: string | null;
}
export interface DesktopPcStatus {
  readonly connected: boolean;
  readonly controlPaused: boolean | null;
  readonly appVersion: string | null;
  readonly chromeExtensionVersion: string | null;
  readonly wakeWordEnabled: boolean | null;
  readonly capabilities: readonly PcCapability[];
}
export type DesktopPcFrame =
  | {
    event: 'pc-command';
    data: {
      id: string; command: string; arguments: Record<string, unknown>; expiresAt: number;
      windowIdentity: true; tabIdentity: true; controlIdentity?: true; windowOnly?: true; userInput: true;
      inputSince?: number;
    };
  }
  | { event: 'pc-cancel'; data: { id: string } }
  | { event: 'pc-voice-state'; data: { active: boolean } };
type Sender = (frame: DesktopPcFrame) => boolean;
type Host = {
  owner: string; session: string; client?: string; send: Sender; status?: DesktopPcStatusInput; namesWindows?: boolean;
};
type Pending = { settle: (reply?: unknown, error?: Error) => void };

const actionHost = new AsyncLocalStorage<{ first?: { host: Host | undefined } }>();

/**
 * Commands run through one returned scope all stay on the PC connection the first of them saw; a scope opened
 * inside another joins it.
 */
export function pcActionScope(): <T>(run: () => T) => T {
  const scope = actionHost.getStore() ?? {};
  return (run) => actionHost.run(scope, run);
}

const defaultTimeoutMs = 15_000;
const maxFrameBytes = 128 * 1024;
// Voice session states that mean Dan is talking to Jarvis; `ended` and `failed` end the session.
const activeVoiceStates = new Set<JarvisActivityEvent['type']>(['listening', 'thinking', 'speaking', 'reconnecting']);
const maxTrackedVoiceSessions = 64;
const wakeTimestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

/**
 * The Windows desktop app as the PC: commands go out as frames on its `/now/events` stream and each answer comes back as one
 * receipt. Answers are returned raw; the PC tools check and explain them.
 */
export class DesktopPcChannel {
  private host: Host | undefined;
  private readonly pending = new Map<string, Pending>();
  private readonly listeners = new Set<() => void>();
  private readonly activeVoiceSessions = new Set<string>();

  constructor(private readonly timeoutMs = defaultTimeoutMs) {}

  /** The newest connection that asks to be the PC host wins; commands the older one still owed fail as disconnected. */
  connect(owner: string, session: string, send: Sender, client?: string): () => void {
    const host: Host = { owner, session, send, ...(client ? { client } : {}) };
    this.replaceHost(host);
    return () => { if (this.host === host) this.replaceHost(undefined); };
  }

  /** Stops an action whose PC connection was replaced or lost after it started. */
  assertSameHost(): void {
    const action = actionHost.getStore();
    if (!action) return;
    action.first ??= { host: this.host };
    if (action.first.host !== this.host) throw new ToolFailure(pcReplaced, mayHaveHappened);
  }

  /** True only when the PC host is the very Windows app a Windows turn came from. */
  isOriginHost(origin: { readonly ownerId: string; readonly clientId: string; readonly held?: () => boolean }): boolean {
    return origin.held?.() !== false && this.host?.client === origin.clientId &&
      this.host.owner.toLowerCase() === origin.ownerId.toLowerCase();
  }

  /** True when the Windows app a turn came from is the PC host and can open and close installed apps. */
  opensAppsFor(origin: { readonly ownerId: string; readonly clientId: string; readonly held?: () => boolean }): boolean {
    return this.isOriginHost(origin) && this.serves('open_app') && this.serves('close_app');
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  updateStatus(owner: string, session: string, status: DesktopPcStatusInput): boolean {
    const host = this.host;
    if (!host || host.owner !== owner || host.session !== session) return false;
    host.status = { ...status, capabilities: [...new Set(status.capabilities)] };
    this.sendVoiceState();
    this.changed();
    return true;
  }

  get connected(): boolean { return this.host?.status !== undefined; }
  get controlPaused(): boolean { return this.host?.status?.controlPaused === true; }

  /**
   * True once this connection has answered in a way only an app that ties input to windows does. An older app never
   * does, so it keeps the targeting it was built for.
   */
  get namesWindows(): boolean { return this.host?.namesWindows === true; }

  hasPendingForSession(session: string): boolean {
    return this.host?.session === session && this.pending.size > 0;
  }

  serves(command: string): boolean {
    return this.host?.status?.capabilities.some((group) => (pcCapabilityGroups[group] as readonly string[]).includes(command)) === true;
  }

  readStatus(): DesktopPcStatus {
    const status = this.host?.status;
    return {
      connected: status !== undefined,
      controlPaused: status ? status.controlPaused : null,
      appVersion: status?.appVersion ?? null,
      chromeExtensionVersion: status?.chromeExtensionVersion ?? null,
      wakeWordEnabled: status ? status.wakeWord : null,
      capabilities: status?.capabilities ?? [],
    };
  }

  /**
   * Sends one command and resolves with the app's raw receipt body (`{type:'result',…}` or `{type:'error',…}`).
   * With `inputSince` the app refuses it once Dan has used his mouse or keyboard after that count. `windowOnly` marks
   * a `uia_snapshot` whose controls will be discarded; an app that ignores it lists them as usual.
   */
  request(
    command: string, args: Record<string, unknown>, signal: AbortSignal, inputSince?: number, windowOnly?: true,
  ): Promise<unknown> {
    const blocked = windowsActionsBlockedTurn.getStore();
    if (blocked && (!this.host || this.host.owner.toLowerCase() === blocked.ownerId.toLowerCase())) {
      assertWindowsActionsAllowed(blocked.ownerId);
    }
    const host = this.host;
    if (!host?.status) throw new ToolRefusal(pcNotOpen);
    if (signal.aborted) throw pcCancellation(signal);
    if (this.pending.size >= 16) throw new ToolFailure('The PC is busy with other commands. Try again in a moment.');
    const id = randomUUID();
    // windowIdentity asks the app for window ids and an explicit "not in front" answer, tabIdentity for the Chrome
    // tab an open or switch landed on, userInput for its count of Dan's own input; older apps ignore them.
    const frame: DesktopPcFrame = {
      event: 'pc-command',
      data: {
        id, command, arguments: args, expiresAt: Date.now() + this.timeoutMs, windowIdentity: true, tabIdentity: true,
        // Kept beside windowOnly, so an app that ignores that one keeps its memory of same-name controls.
        ...(command === 'uia_snapshot' ? { controlIdentity: true as const } : {}),
        ...(windowOnly ? { windowOnly } : {}),
        userInput: true, ...(inputSince === undefined ? {} : { inputSince }),
      },
    };
    if (Buffer.byteLength(JSON.stringify(frame.data)) > maxFrameBytes) throw new ToolRefusal('The PC command is too large.');
    return new Promise((resolve, reject) => {
      const cancel = (error: Error) => {
        if (!this.pending.has(id)) return;
        settle(undefined, error);
        try { host.send({ event: 'pc-cancel', data: { id } }); } catch { /* A disconnected app drops its pending work too. */ }
      };
      const abort = () => cancel(pcCancellation(signal));
      const timer = setTimeout(() => cancel(new ToolFailure(pcTimedOut, mayHaveHappened)), this.timeoutMs);
      timer.unref();
      const settle = (reply?: unknown, error?: Error) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(reply);
      };
      this.pending.set(id, { settle });
      signal.addEventListener('abort', abort, { once: true });
      let sent: boolean;
      try { sent = host.send(frame); } catch { sent = false; }
      if (!sent) settle(undefined, new ToolFailure(pcCommandFailed));
    });
  }

  receipt(owner: string, session: string, id: string, reply: unknown): boolean {
    const host = this.host;
    const call = this.pending.get(id);
    if (!call || !host || host.owner !== owner || host.session !== session) return false;
    if (showsWindowNaming(reply)) host.namesWindows = true;
    call.settle(reply);
    return true;
  }

  isHost(owner: string, session: string): boolean {
    return this.host?.owner === owner && this.host.session === session;
  }

  /** The app pauses its wake-word listener while any Jarvis voice session is active. */
  observeActivity(event: JarvisActivityEvent | JarvisVoiceWakeEvent | BackgroundJobEvent): void {
    if (event.type === 'voice.wake' || event.type === 'job' || event.source !== 'voice') return;
    const wasActive = this.activeVoiceSessions.size > 0;
    if (event.type === 'ended' || event.type === 'failed') {
      this.activeVoiceSessions.delete(event.activityId);
    } else if (activeVoiceStates.has(event.type) && !this.activeVoiceSessions.has(event.activityId)) {
      if (this.activeVoiceSessions.size >= maxTrackedVoiceSessions) {
        this.activeVoiceSessions.delete(this.activeVoiceSessions.values().next().value as string);
      }
      this.activeVoiceSessions.add(event.activityId);
    }
    if (wasActive !== this.activeVoiceSessions.size > 0) this.sendVoiceState();
  }

  dispose(): void {
    this.replaceHost(undefined);
    this.listeners.clear();
  }

  private sendVoiceState(): void {
    const host = this.host;
    if (!host?.status?.wakeWord) return;
    try { host.send({ event: 'pc-voice-state', data: { active: this.activeVoiceSessions.size > 0 } }); } catch { /* Resent with the next status. */ }
  }

  /** Fails what the previous host still owed and asks it to stop: a later Stop can no longer reach it. */
  private replaceHost(next: Host | undefined): void {
    const previous = this.host;
    // Switch and clear the queue before sending, so a re-entrant call sees only the new host and its own commands.
    this.host = next;
    if (!previous) return;
    const owed = [...this.pending];
    for (const [, call] of owed) call.settle(undefined, new ToolFailure(pcDisconnected, mayHaveHappened));
    for (const [id] of owed) {
      try { previous.send({ event: 'pc-cancel', data: { id } }); } catch { /* A lost stream makes the app drop its own work. */ }
    }
    this.changed();
  }

  private changed(): void {
    for (const listener of this.listeners) {
      try { listener(); } catch { /* A status listener must not break the channel. */ }
    }
  }
}

/** A window id, "not in front" or "started, not verified": older apps send none of these. */
function showsWindowNaming(reply: unknown): boolean {
  const answer = reply as { type?: unknown; result?: unknown } | null | undefined;
  if (answer?.type !== 'result') return false;
  const result = answer.result as { windowId?: unknown; foreground?: unknown; launched?: unknown } | null | undefined;
  return typeof result?.windowId === 'string' || result?.foreground === false || result?.launched === true;
}

export function isWakeTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !wakeTimestampPattern.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

export function registerDesktopPcRoutes(app: FastifyInstance, channel: DesktopPcChannel): void {
  const session = { type: 'string', format: 'uuid' } as const;
  const owner = (request: { principal?: { objectId: string } | null }) => {
    const id = request.principal?.objectId;
    return id && id.toLowerCase() === app.ownerObjectId.toLowerCase() ? id : undefined;
  };
  let unsubscribe: (() => void) | undefined;
  app.addHook('onReady', async () => {
    if (app.hasDecorator('jarvisActivityHub')) unsubscribe = app.jarvisActivityHub.subscribe((event) => channel.observeActivity(event));
  });
  app.addHook('onClose', async () => { unsubscribe?.(); });

  app.post<{ Body: DesktopPcStatusInput & { sessionId: string } }>('/now/windows/pc/status', {
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['sessionId', 'controlPaused', 'wakeWord', 'capabilities'],
        properties: {
          sessionId: session,
          controlPaused: { type: 'boolean' },
          wakeWord: { type: 'boolean' },
          capabilities: { type: 'array', maxItems: capabilityNames.length, items: { type: 'string', enum: capabilityNames } },
          appVersion: { type: 'string', minLength: 1, maxLength: 32, pattern: '^[A-Za-z0-9.+_-]+$' },
          chromeExtensionVersion: { type: ['string', 'null'], minLength: 1, maxLength: 32, pattern: '^[A-Za-z0-9.+_-]+$' },
        },
      },
    },
  }, async (request, reply) => {
    const ownerId = owner(request);
    if (!ownerId) return reply.code(403).send();
    const { sessionId, ...status } = request.body;
    return reply.code(channel.updateStatus(ownerId, sessionId, status) ? 204 : 409).send();
  });

  type Receipt = { sessionId: string; type: 'result' | 'error'; result?: unknown; error?: unknown; userInput?: number };
  app.post<{ Params: { id: string }; Body: Receipt }>('/now/windows/pc/:id/receipt', {
    bodyLimit: 1_200_000,
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: session } },
      body: {
        type: 'object', additionalProperties: false, required: ['sessionId', 'type'],
        properties: {
          sessionId: session, type: { type: 'string', enum: ['result', 'error'] }, result: {},
          error: { type: 'string', maxLength: 32 }, userInput: { type: 'integer' },
        },
      },
    },
  }, async (request, reply) => {
    const ownerId = owner(request);
    if (!ownerId) return reply.code(403).send();
    const { sessionId, ...answer } = request.body;
    return reply.code(channel.receipt(ownerId, sessionId, request.params.id, answer) ? 204 : 409).send();
  });

  app.post<{ Body: { sessionId: string; at: string } }>('/now/windows/pc/wake', {
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['sessionId', 'at'],
        properties: { sessionId: session, at: { type: 'string', maxLength: 24 } },
      },
    },
  }, async (request, reply) => {
    const ownerId = owner(request);
    if (!ownerId) return reply.code(403).send();
    if (!isWakeTimestamp(request.body.at)) return reply.code(400).send({ error: 'Expected a UTC timestamp with milliseconds' });
    if (!channel.isHost(ownerId, request.body.sessionId)) return reply.code(409).send();
    app.jarvisActivityHub.publish({ type: 'voice.wake', at: request.body.at });
    request.log.info('pc.wake_word');
    return reply.code(204).send();
  });
}
