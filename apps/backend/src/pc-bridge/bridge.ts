import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import WebSocket, { type RawData } from 'ws';
import type { BackgroundJobEvent, JarvisActivityEvent, JarvisVoiceWakeEvent } from '@jarvis/contracts';
import {
  isWakeTimestamp, mayHaveHappened, pcCancellation, pcCommandFailed, pcDisconnected, pcNotOpen, pcPaused, pcTimedOut,
} from '../core/desktop-pc.js';
import { ToolFailure, ToolRefusal } from '../core/tool-registry.js';
import { readPcReply, type LegacyPcHost, type PcCommand } from '../pc/pc-tools.js';
import { MAX_WEBSOCKET_PAYLOAD_BYTES } from '../websocket.js';

export { PC_BRIDGE_SUBPROTOCOL } from '../websocket.js';

/**
 * The older PC host: the .NET tray app in `pc-bridge/`, connected over its own WebSocket. It serves the commands the desktop
 * app does not advertise yet (see `PcDispatcher`), and is deleted together with `pc-bridge/` once the app serves them all.
 */

const MAX_MESSAGE_BYTES = 128 * 1024;
const MAX_CAPTURE_RESPONSE_BYTES = MAX_WEBSOCKET_PAYLOAD_BYTES;
const DEFAULT_TIMEOUT_MS = 15_000;
const idPattern = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu;
const controlActions = new Set<PcCommand['name']>([
  'open_url', 'open_app', 'close_app', 'open_folder', 'focus_window', 'uia_act', 'browser_act', 'media',
  'window_capture', 'window_text', 'click_point', 'scroll_point', 'open_file', 'clipboard_write',
]);
// Voice session states that mean Dan is talking to Jarvis; `ended` and `failed` end the session.
const activeVoiceStates = new Set<JarvisActivityEvent['type']>(['listening', 'thinking', 'speaking', 'reconnecting']);
const maxTrackedVoiceSessions = 64;

interface PendingCommand {
  command: PcCommand;
  resolve: (result: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  signal: AbortSignal;
  abort: () => void;
}

export interface PcBridgeConnectionOptions {
  readonly timeoutMs?: number;
  /** Told whenever the tray app connects, disconnects or changes its pause switch. */
  readonly onChange?: () => void;
}

export class PcBridgeConnection implements LegacyPcHost {
  private socket: WebSocket | undefined;
  private readonly pending = new Map<string, PendingCommand>();
  private paused = false;
  private wakeWordListening = false;
  private onWakeWord: ((at: string) => void) | undefined;
  private readonly activeVoiceSessions = new Set<string>();
  private readonly timeoutMs: number;
  private closed = false;

  constructor(private readonly options: PcBridgeConnectionOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  get connected(): boolean { return this.socket?.readyState === WebSocket.OPEN; }
  get controlPaused(): boolean { return this.connected && this.paused; }

  attach(socket: WebSocket, onWakeWord?: (at: string) => void): void {
    if (this.closed) {
      socket.close(1001, 'Backend shutting down');
      return;
    }
    if (this.socket?.readyState === WebSocket.OPEN || this.socket?.readyState === WebSocket.CONNECTING) {
      socket.close(1008, 'Bridge already connected');
      return;
    }
    this.socket = socket;
    this.onWakeWord = onWakeWord;
    this.wakeWordListening = false;
    this.paused = false;
    socket.on('message', (data, isBinary) => this.receive(socket, data, isBinary));
    socket.once('close', () => this.detach(socket));
    socket.once('error', () => this.detach(socket));
    this.options.onChange?.();
  }

  // The bridge pauses its wake-word listener while any Jarvis voice session is active.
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

  async close(): Promise<void> {
    this.closed = true;
    const socket = this.socket;
    this.socket = undefined;
    if (socket && socket.readyState === WebSocket.OPEN) socket.close(1001, 'Backend shutting down');
    this.rejectPending(new ToolFailure(pcDisconnected, mayHaveHappened));
  }

  execute(command: PcCommand, signal: AbortSignal): Promise<Record<string, unknown>> {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new ToolRefusal(pcNotOpen);
    if (this.paused && controlActions.has(command.name)) throw new ToolRefusal(pcPaused);
    if (signal.aborted) throw pcCancellation(signal);
    if (this.pending.size >= 16) throw new ToolFailure('The PC is busy with other commands. Try again in a moment.');

    const id = randomUUID();
    const envelope = JSON.stringify({ id, type: 'command', command: command.name, arguments: command.arguments });
    if (Buffer.byteLength(envelope) > MAX_MESSAGE_BYTES) throw new ToolRefusal('The PC command is too large.');

    return new Promise((resolve, reject) => {
      const pending: PendingCommand = {
        command,
        resolve,
        reject,
        signal,
        timer: setTimeout(() => this.finish(id, new ToolFailure(pcTimedOut, mayHaveHappened)), this.timeoutMs),
        abort: () => this.finish(id, pcCancellation(signal)),
      };
      pending.timer.unref();
      this.pending.set(id, pending);
      signal.addEventListener('abort', pending.abort, { once: true });
      socket.send(envelope, (error) => {
        if (error) this.finish(id, new ToolFailure(pcCommandFailed));
      });
    });
  }

  registerRoutes(app: FastifyInstance): void {
    app.get('/pc-bridge/connect', {
      websocket: true,
      config: { jarvisPcBridge: true },
    }, (socket, request) => {
      if (!request.pcBridgePrincipal) {
        socket.close(1008, 'Unauthorized');
        return;
      }
      this.attach(socket, (at) => {
        app.jarvisActivityHub.publish({ type: 'voice.wake', at });
        request.log.info('pc.wake_word');
      });
    });
    let unsubscribeActivity: (() => void) | undefined;
    app.addHook('onReady', async () => {
      unsubscribeActivity = app.jarvisActivityHub.subscribe((event) => this.observeActivity(event));
    });
    app.addHook('onClose', async () => { unsubscribeActivity?.(); });
  }

  private receive(socket: WebSocket, data: RawData, isBinary: boolean): void {
    if (socket !== this.socket) return;
    const payload = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
    const invalid = (code: number, reason: string) => {
      socket.close(code, reason);
      this.detach(socket);
    };
    if (isBinary || payload.byteLength > MAX_CAPTURE_RESPONSE_BYTES) return invalid(1009, 'Invalid bridge response');

    let response: unknown;
    try {
      response = JSON.parse(payload.toString('utf8'));
    } catch {
      return invalid(1007, 'Invalid bridge response');
    }
    if (isRecord(response) && response.type === 'status') {
      const keys = Object.keys(response).length;
      if (typeof response.controlPaused !== 'boolean' ||
          !(keys === 2 || (keys === 3 && typeof response.wakeWord === 'boolean'))) {
        return invalid(1007, 'Invalid bridge status');
      }
      this.wakeWordListening = response.wakeWord === true;
      this.paused = response.controlPaused;
      this.options.onChange?.();
      this.sendVoiceState();
      return;
    }
    if (isRecord(response) && response.type === 'wake_word') {
      if (Object.keys(response).length !== 2 || !isWakeTimestamp(response.at)) return invalid(1007, 'Invalid bridge event');
      this.onWakeWord?.(response.at);
      return;
    }
    if (!isRecord(response) || typeof response.id !== 'string' || !idPattern.test(response.id)) {
      return invalid(1007, 'Invalid bridge response');
    }

    const pending = this.pending.get(response.id);
    if (!pending) return;
    if (payload.byteLength > MAX_MESSAGE_BYTES && pending.command.name !== 'window_capture') {
      return invalid(1009, 'Invalid bridge response');
    }
    try {
      this.finish(response.id, undefined, readPcReply(pending.command, response));
    } catch (error) {
      this.finish(response.id, error as Error);
    }
  }

  private finish(id: string, error?: Error, result?: Record<string, unknown>): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    pending.signal.removeEventListener('abort', pending.abort);
    if (error) pending.reject(error);
    else pending.resolve(result!);
  }

  private sendVoiceState(): void {
    const socket = this.socket;
    if (!this.wakeWordListening || !socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({ type: 'voice_state', active: this.activeVoiceSessions.size > 0 }), () => {});
  }

  private detach(socket: WebSocket): void {
    if (this.socket !== socket) return;
    this.socket = undefined;
    this.onWakeWord = undefined;
    this.wakeWordListening = false;
    this.paused = false;
    this.rejectPending(new ToolFailure(pcDisconnected, mayHaveHappened));
    this.options.onChange?.();
  }

  private rejectPending(error: Error): void {
    for (const id of this.pending.keys()) this.finish(id, error);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
