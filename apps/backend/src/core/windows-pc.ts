import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { ToolFailure } from './tool-registry.js';
import { windowsTurn } from './windows-origin.js';

/** What the Windows app can do for the PC tools. The app lists the ones it serves in the `x-jarvis-windows-capabilities` header of `/now/events`. */
export const windowsPcCapabilities = ['apps', 'media', 'clipboard', 'windows', 'chrome', 'wake'] as const;
export type WindowsPcCapability = typeof windowsPcCapabilities[number];
export const windowsCapabilitiesHeader = 'x-jarvis-windows-capabilities';
export const windowsPcErrorCodes = ['not_allowed', 'browser_off', 'paused', 'too_large', 'blocked', 'stale', 'covered', 'not_found', 'failed'] as const;
export type WindowsPcErrorCode = typeof windowsPcErrorCodes[number];

/** Unknown names are ignored, so an older backend never rejects a newer app. A missing or malformed header means no capabilities. */
export function parseWindowsPcCapabilities(value: unknown): readonly WindowsPcCapability[] {
  if (typeof value !== 'string' || value.length > 200) return [];
  const names = new Set(value.split(',').map((name) => name.trim()));
  return windowsPcCapabilities.filter((name) => names.has(name));
}

export interface WindowsPcFrame {
  readonly id: string;
  readonly command: string;
  readonly arguments: Record<string, unknown>;
  /** Epoch milliseconds. The app refuses a frame that is expired or more than 30 s ahead. */
  readonly expiresAt: number;
}
type Sender = (frame: WindowsPcFrame | { id: string; cancel: true }) => boolean;
export type WindowsPcAnswer = { readonly result: Record<string, unknown> } | { readonly error: WindowsPcErrorCode };
type Pending = { owner: string; session: string; settle: (answer?: WindowsPcAnswer, failure?: Error) => void };
interface Connection {
  readonly owner: string;
  readonly clientId: string;
  readonly capabilities: ReadonlySet<WindowsPcCapability>;
  readonly send: Sender;
}

/** The one refusal every PC tool gives when neither the Windows app nor the PC bridge can be reached. */
export const pcOffline = 'Jarvis is not open on the PC (the desktop app is not connected and the PC bridge is offline).';

export const windowsPcTimeoutMs = 15_000;
export const windowsPcMaxPending = 16;
const disconnected = 'Jarvis on the PC disconnected before it answered; the action may not have happened.';
const timedOut = 'Jarvis on the PC did not answer in time; the action may not have happened.';

/** One command at a time per call: the backend sends a frame over `/now/events` and the app answers on the receipt route. */
export class WindowsPcChannel {
  private readonly connections = new Map<string, Connection>();
  private readonly pending = new Map<string, Pending>();

  connect(owner: string, session: string, clientId: string, capabilities: readonly WindowsPcCapability[], send: Sender): () => void {
    this.connections.set(session, { owner: owner.toLowerCase(), clientId, capabilities: new Set(capabilities), send });
    return () => {
      this.connections.delete(session);
      for (const call of this.pending.values()) if (call.session === session) call.settle(undefined, new ToolFailure(disconnected, { outcomeUnknown: true }));
    };
  }

  /**
   * The session that serves every capability in `needs`: the originating app of the turn when there is one, otherwise the app
   * that connected last. An originating app that cannot serve them is never swapped for another PC.
   */
  find(owner: string, needs: readonly WindowsPcCapability[]): string | undefined {
    const served = (connection: Connection) => connection.owner === owner.toLowerCase() && needs.every((need) => connection.capabilities.has(need));
    const origin = windowsTurn.getStore();
    const candidates = [...this.connections].filter(([, connection]) => !origin || connection.clientId === origin.clientId);
    const match = candidates.filter(([, connection]) => served(connection)).at(-1);
    return match?.[0];
  }

  /** Whether the app that serves `wake` reports wakes; the wake route checks it before it publishes. */
  serves(owner: string, session: string, capability: WindowsPcCapability): boolean {
    const connection = this.connections.get(session);
    return connection?.owner === owner.toLowerCase() && connection.capabilities.has(capability);
  }

  request(owner: string, session: string, command: string, args: Record<string, unknown>, signal: AbortSignal): Promise<WindowsPcAnswer> {
    signal.throwIfAborted();
    const connection = this.connections.get(session);
    if (connection?.owner !== owner.toLowerCase()) throw new ToolFailure(disconnected, { outcomeUnknown: true });
    if (this.pending.size >= windowsPcMaxPending) throw new ToolFailure('Jarvis on the PC is busy with other commands. Try again in a moment.');
    const id = randomUUID();
    const expiresAt = Date.now() + windowsPcTimeoutMs;
    return new Promise((resolve, reject) => {
      const stop = (failure?: Error) => {
        if (!this.pending.has(id)) return;
        settle(undefined, failure ?? new Error('PC command was cancelled'));
        try { connection.send({ id, cancel: true }); } catch { /* A disconnected app also drops its pending work. */ }
      };
      // A deadline that ran out is a failure Dan should hear about; a caller that went away needs no answer.
      const onAbort = () => stop(signal.reason instanceof Error && signal.reason.name === 'TimeoutError'
        ? new ToolFailure(timedOut, { outcomeUnknown: true }) : undefined);
      const timer = setTimeout(() => stop(new ToolFailure(timedOut, { outcomeUnknown: true })), expiresAt - Date.now());
      const settle = (answer?: WindowsPcAnswer, failure?: Error) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        if (answer) resolve(answer);
        else reject(failure);
      };
      this.pending.set(id, { owner: owner.toLowerCase(), session, settle });
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        if (!connection.send({ id, command, arguments: args, expiresAt })) stop(new ToolFailure('Jarvis on the PC could not be reached.'));
      } catch { stop(new ToolFailure('Jarvis on the PC could not be reached.')); }
    });
  }

  receipt(owner: string, session: string, id: string, answer: WindowsPcAnswer): boolean {
    const call = this.pending.get(id);
    if (!call || call.owner !== owner.toLowerCase() || call.session !== session) return false;
    call.settle(answer);
    return true;
  }
}

const wakeTimestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
export function wakeTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string' || !wakeTimestampPattern.test(value)) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? value : undefined;
}

/** The largest accepted receipt body: a window capture is up to 1,000,000 base64 characters. */
export const windowsPcReceiptLimit = 1_200_000;

export function registerWindowsPcRoutes(app: FastifyInstance) {
  type Receipt = { sessionId: string; result?: Record<string, unknown>; error?: WindowsPcErrorCode };
  app.post<{ Params: { id: string }; Body: Receipt }>('/now/windows/pc/:id/receipt', {
    bodyLimit: windowsPcReceiptLimit,
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } },
      body: { type: 'object', additionalProperties: false, required: ['sessionId'],
        properties: { sessionId: { type: 'string', format: 'uuid' }, result: { type: 'object' }, error: { enum: windowsPcErrorCodes } } },
    },
  }, async (request, reply) => {
    const owner = request.principal?.objectId;
    if (!owner || owner.toLowerCase() !== app.ownerObjectId.toLowerCase()) return reply.code(403).send();
    const { sessionId, result, error } = request.body;
    if ((result === undefined) === (error === undefined)) return reply.code(400).send({ error: 'Send either a result or an error.' });
    const accepted = app.workspaceCommands.windowsPc.receipt(owner, sessionId, request.params.id, error ? { error } : { result: result! });
    return reply.code(accepted ? 204 : 409).send();
  });

  // The app heard the wake word. The echo reaches every client as the `voice-wake` event, the same one the PC bridge produces.
  let lastWake = 0;
  app.post<{ Body: { sessionId: string; at: string } }>('/now/windows/wake', {
    bodyLimit: 1024,
    schema: {
      body: { type: 'object', additionalProperties: false, required: ['sessionId', 'at'],
        properties: { sessionId: { type: 'string', format: 'uuid' }, at: { type: 'string', maxLength: 24 } } },
    },
  }, async (request, reply) => {
    const owner = request.principal?.objectId;
    if (!owner || owner.toLowerCase() !== app.ownerObjectId.toLowerCase()) return reply.code(403).send();
    const at = wakeTimestamp(request.body.at);
    if (!at) return reply.code(400).send({ error: 'Send the wake time as yyyy-MM-ddTHH:mm:ss.fffZ.' });
    if (!app.workspaceCommands.windowsPc.serves(owner, request.body.sessionId, 'wake')) return reply.code(409).send();
    const now = Date.now();
    if (now - lastWake < 1_000) return reply.code(429).send();
    lastWake = now;
    app.jarvisActivityHub.publish({ type: 'voice.wake', at });
    request.log.info('windows_pc.wake_word');
    return reply.code(204).send();
  });
}
