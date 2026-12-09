import { refuseGmailComputerAccess } from '../core/gmail-access-policy.js';
import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import WebSocket, { type RawData } from 'ws';
import {
  isClipboardReadResult,
  isClipboardText,
  isClipboardWriteResult,
  type BackgroundJobEvent,
  type ClipboardReadResult,
  type JarvisActivityEvent,
  type JarvisVoiceWakeEvent,
} from '@jarvis/contracts';
import { defaultSettings, readSettings } from '../core/settings.js';
import { ToolFailure, ToolRefusal } from '../core/tool-registry.js';
import type { BackendModule } from '../modules.js';
import {
  isIrreversibleKeySequence,
  isSafeKeySequence,
  type KeySequence,
} from '../core/keyboard-actions.js';
import {
  checkPcActGoal,
  runPcAct,
  type PcActBridge,
  type PcActOptions,
  type PcActOperation,
  type PcActPlanner,
  type PcActVisionModel,
} from './pc-act.js';
import { MAX_WEBSOCKET_PAYLOAD_BYTES } from '../websocket.js';
import { pcOffline, wakeTimestamp, type WindowsPcCapability, type WindowsPcChannel } from '../core/windows-pc.js';

export { PC_BRIDGE_SUBPROTOCOL } from '../websocket.js';

const MAX_MESSAGE_BYTES = 128 * 1024;
const MAX_CAPTURE_RESPONSE_BYTES = MAX_WEBSOCKET_PAYLOAD_BYTES;
const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_STARTUP_GRACE_MS = 2 * 60_000;
// Transport failures reach Dan through the tool result; an untyped Error would only ever show as "Tool execution failed".
const pcDisconnected = 'The PC bridge disconnected before it answered; the action may not have happened.';
const pcCommandFailed = 'The PC bridge could not complete that command.';
const pcTimedOut = 'The PC bridge did not answer in time; the action may not have happened.';
const pcUnreadable = 'The PC bridge answered in a way Jarvis could not read; the action may not have happened.';
// The three texts above that say "may not have happened": the PC may have acted, so they are shown without "Not done." in front.
const mayHaveHappened = { outcomeUnknown: true } as const;

/** A deadline that ran out is a failure Dan should hear about; a caller that went away needs no answer. */
function cancellation(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error && reason.name === 'TimeoutError' ? new ToolFailure(pcTimedOut, mayHaveHappened) : new Error('PC bridge command was cancelled');
}
const idPattern = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu;
const controlActions = new Set<PcCommand['name']>([
  'open_url', 'open_app', 'close_app', 'open_folder', 'focus_window', 'uia_act', 'browser_act', 'media',
  'window_capture', 'click_point', 'scroll_point', 'open_file', 'clipboard_write',
]);
// Voice session states that mean Dan is talking to Jarvis; `ended` and `failed` end the session.
const activeVoiceStates = new Set<JarvisActivityEvent['type']>(['listening', 'thinking', 'speaking', 'reconnecting']);
const maxTrackedVoiceSessions = 64;
const mediaActions = ['play_pause', 'next', 'previous', 'volume_up', 'volume_down', 'mute'] as const;
const clipboardSecretAssignment =
  /(\b(?:password|passwd|pwd|token|access[_ -]?token|refresh[_ -]?token|api[_ -]?key|access[_ -]?key|private[_ -]?key|key|secret|client[_ -]?secret|authorization)\b\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/giu;
const clipboardBearerToken = /\bBearer\s+\S+/giu;
const clipboardKnownToken =
  /\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|js\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43})\b/gu;
const clipboardPrivateKey =
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/gu;

function redactClipboardSecrets(value: string): string {
  return value
    .replace(clipboardSecretAssignment, '$1[REDACTED]')
    .replace(clipboardBearerToken, '[REDACTED]')
    .replace(clipboardKnownToken, '[REDACTED]')
    .replace(clipboardPrivateKey, '[REDACTED PRIVATE KEY]');
}

type PcCommand =
  | { name: 'open_url'; arguments: { url: string } }
  | { name: 'open_app'; arguments: { app: string } }
  | { name: 'close_app'; arguments: { app: string } }
  | { name: 'media'; arguments: { action: typeof mediaActions[number] } }
  | { name: 'open_folder'; arguments: { relativePath: string } }
  | { name: 'open_file'; arguments: { relativePath: string } }
  | { name: 'active_window'; arguments: Record<string, never> }
  | { name: 'focus_window'; arguments: { title: string } }
  | { name: 'uia_snapshot'; arguments: Record<string, never> }
  | {
    name: 'uia_act';
    arguments:
      | {
      snapshotId: string;
      elementIndex: number;
      action: 'click' | 'type' | 'scroll_up' | 'scroll_down';
      confirmed?: boolean;
      text?: string;
      }

      | {
        snapshotId: string;
        action: 'keys';
        keys: KeySequence;
        confirmed: boolean;
        closeIntent: boolean;
      }
      | {
        snapshotId: string;
        action: 'type_focused';
        text: string;
      };
  }
  | { name: 'window_capture'; arguments: Record<string, never> }
  | {
    name: 'click_point';
    arguments: { snapshotId: string; x: number; y: number; confirmed: boolean };
  }
  | {
    name: 'scroll_point';
    arguments: { snapshotId: string; x: number; y: number; direction: 'up' | 'down' };
  }

  | { name: 'browser_tabs'; arguments: { offset?: number } }
  | { name: 'browser_snapshot'; arguments: { tabId: string } }
  | { name: 'clipboard_read'; arguments: Record<string, never> }
  | { name: 'clipboard_write'; arguments: { text: string } }
  | {
    name: 'browser_act';
    arguments:
      | {
      tabId: string;
      snapshotId: string;
      elementIndex: number;
      action: 'click' | 'type' | 'select' | 'scroll' | 'wait';
      confirmed?: boolean;
      text?: string;
      value?: string;
      direction?: 'up' | 'down';
      waitMs?: number;
      }
      | {
        tabId: string;
        snapshotId: string;
        action: 'keys';
        keys: KeySequence;
        confirmed: boolean;
        closeIntent: boolean;
      }
      | {
        tabId: string;
        snapshotId: string;
        action: 'type_focused';
        text: string;
      };
  };

interface PendingCommand {
  command: PcCommand['name'];
  /** Keys or text typed into Chrome's focused field: the bridge's `blocked` answer then has two possible causes. */
  keyboard: boolean;
  resolve: (result: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  signal: AbortSignal;
  abort: () => void;
}

type BrowserActionRequest =
  | {
    tabId: string;
    snapshotId: string;
    action: 'keys';
    keys: KeySequence;
    closeIntent: boolean;
    requiresConfirmation: boolean;
  }
  | {
    tabId: string;
    snapshotId: string;
    action: 'type_focused';
    text: string;
    requiresConfirmation?: boolean;
  }
  | {
    tabId: string;
    snapshotId: string;
    elementIndex: number;
    action: 'click';
    requiresConfirmation?: boolean;
  }
  | {
    tabId: string;
    snapshotId: string;
    elementIndex: number;
    action: 'type';
    text: string;
    requiresConfirmation?: boolean;
  }
  | {
    tabId: string;
    snapshotId: string;
    elementIndex: number;
    action: 'select';
    value: string;
    requiresConfirmation?: boolean;
  }
  | {
    tabId: string;
    snapshotId: string;
    elementIndex: number;
    action: 'scroll';
    direction: 'up' | 'down';
    requiresConfirmation?: boolean;
  }
  | {
    tabId: string;
    snapshotId: string;
    elementIndex: number;
    action: 'wait';
    waitMs: number;
    requiresConfirmation?: boolean;
  };

export interface PcBridgeConnectionOptions {
  readonly timeoutMs?: number;
  readonly startupGraceMs?: number;
  readonly onStatusChange?: (online: boolean, controlPaused?: boolean) => void | Promise<void>;
  readonly onStatusError?: (error: unknown) => void;
}

export interface PcBridgeModuleOptions extends PcBridgeConnectionOptions {
  readonly pcActPlanner?: PcActPlanner;
  readonly pcActVisionModel?: PcActVisionModel;
  readonly recipes?: PcActOptions['recipes'];
  readonly onPcActStep?: PcActOptions['onStep'];
  readonly runRequested?: <T>(
    summary: string,
    action: () => Promise<T>,
    signal: AbortSignal,
  ) => Promise<T>;
}

export interface PcBridgeStatus {
  readonly connected: boolean;
  readonly controlPaused: boolean | null;
  readonly bridgeVersion: string | null;
  readonly chromeExtensionVersion: string | null;
  readonly wakeWordEnabled: boolean | null;
}

export interface PcBridgeModule extends BackendModule {
  readonly connection: PcBridgeConnection;
}

type PcBridgeTimingLogger = Pick<FastifyRequest['log'], 'info'>;

/** What the PC tools run commands on: the PC bridge, or the Windows app over the `/now/events` channel. */
interface PcExecutor {
  execute(command: PcCommand, signal: AbortSignal, logger: PcBridgeTimingLogger): Promise<Record<string, unknown>>;
}

function isKeyboardCommand(command: PcCommand): boolean {
  return command.name === 'browser_act' && (command.arguments.action === 'keys' || command.arguments.action === 'type_focused');
}

/** Maps a PC answer `error` code to the refusal or failure Dan hears. The texts differ only in who is named. */
function pcAnswerError(error: unknown, command: PcCommand['name'], keyboard: boolean, desktop: boolean): Error {
  const who = desktop ? 'Jarvis on the PC' : 'The PC bridge';
  if (error === 'not_allowed') return new ToolRefusal(`${who} refused that action.`);
  if (error === 'browser_off') return new ToolRefusal(desktop
    ? 'Chrome browser automation is off in the Jarvis app settings on the PC.'
    : 'Chrome browser automation is off in the PC bridge settings.');
  if (error === 'paused') return new ToolRefusal(desktop
    ? 'Jarvis control is paused in the Jarvis app on the PC. Resume it there to act on the PC.'
    : 'Jarvis control is paused in the PC bridge. Resume it from the tray menu to act on the PC.');
  if (error === 'too_large' && command === 'clipboard_read') return new ToolRefusal(
    'The clipboard text exceeds the 20 KiB limit; no clipboard content was returned.',
  );
  if (error === 'blocked') return new ToolRefusal(
    command === 'uia_act'
      ? 'That Windows control is sensitive or unsupported; no action was performed.'
      : command === 'window_capture' || command === 'click_point' || command === 'scroll_point'
        ? 'Screen capture or visual control is blocked while a sensitive field is focused.'
        : keyboard
          ? 'Nothing was typed or pressed: Chrome has to be the window in front, and the focused field must not be a sensitive one.'
          : 'Typing into a password, payment-card, one-time-code, or other sensitive field is blocked.',
  );
  if (error === 'stale') return new ToolRefusal(
    command.startsWith('uia_') || command === 'click_point' || command === 'scroll_point'
      ? 'That Windows control is stale. Take a new snapshot before acting.'
      : 'That browser element is stale. Take a new snapshot before acting.',
  );
  if (error === 'covered') return new ToolRefusal('That browser element is covered by another page element; it was not activated.');
  if (error === 'not_found' && command.startsWith('browser_')) return new ToolRefusal('Chrome or the requested local tab is unavailable.');
  if (error === 'not_found' && command === 'close_app') return new ToolRefusal('No open window of that app was found; nothing was closed.');
  if (error === 'not_found' && command === 'open_app') return new ToolRefusal('No installed app matched that name; nothing was launched.');
  if (error === 'not_found') return new ToolRefusal(
    command === 'window_capture'
      ? 'The foreground Windows window is unavailable.'
      : command.startsWith('uia_')
        ? 'The foreground Windows app or requested control was not found.'
        : 'The requested app, folder, or window was not found.',
  );
  return new ToolFailure(desktop ? 'Jarvis on the PC could not complete that command.' : pcCommandFailed);
}

/** Runs commands on the Windows app. The safety checks live in the tool helpers, so they apply to either transport. */
class DesktopPcExecutor implements PcExecutor {
  constructor(private readonly channel: WindowsPcChannel, private readonly owner: string, private readonly session: string) {}

  async execute(command: PcCommand, signal: AbortSignal, logger: PcBridgeTimingLogger): Promise<Record<string, unknown>> {
    const startedAt = performance.now();
    let outcome: 'ok' | 'refused' | 'error' = 'error';
    try {
      const envelope = JSON.stringify({ command: command.name, arguments: command.arguments });
      if (Buffer.byteLength(envelope) > MAX_MESSAGE_BYTES) throw new ToolRefusal('The PC command is too large.');
      const answer = await this.channel.request(this.owner, this.session, command.name, command.arguments, signal);
      if ('error' in answer) throw pcAnswerError(answer.error, command.name, isKeyboardCommand(command), true);
      const size = command.name === 'window_capture' ? 0 : Buffer.byteLength(JSON.stringify(answer.result));
      if (size > MAX_MESSAGE_BYTES || !validResult(command.name, answer.result)) {
        throw new ToolFailure('Jarvis on the PC answered in a way Jarvis could not read; the action may not have happened.', mayHaveHappened);
      }
      outcome = 'ok';
      return answer.result;
    } catch (error) {
      outcome = error instanceof ToolRefusal ? 'refused' : 'error';
      throw error;
    } finally {
      logger.info({
        command: command.name,
        transport: 'desktop',
        outcome,
        roundTripMs: Number(Math.max(0, performance.now() - startedAt).toFixed(2)),
      }, 'pc_bridge.command_timing');
    }
  }
}

/**
 * Picks the transport once per tool call, on the first command, so input validation still runs before the offline refusal and
 * snapshot ids never cross transports. The Windows app wins when it has declared every capability the tool needs; the PC bridge
 * is the fallback while it exists.
 */
function pcTransport(bridge: PcBridgeConnection, request: FastifyRequest, needs: readonly WindowsPcCapability[]): PcExecutor {
  let chosen: PcExecutor | undefined;
  const choose = (): PcExecutor => {
    const owner = request.server?.ownerObjectId;
    const channel = request.server?.workspaceCommands?.windowsPc;
    const session = owner && channel ? channel.find(owner, needs) : undefined;
    if (owner && channel && session) return new DesktopPcExecutor(channel, owner, session);
    if (bridge.readStatus().connected) return bridge;
    throw new ToolRefusal(pcOffline);
  };
  return { execute: (command, signal, logger) => (chosen ??= choose()).execute(command, signal, logger) };
}

export class PcBridgeConnection {
  private socket: WebSocket | undefined;
  private readonly pending = new Map<string, PendingCommand>();
  private status: boolean | undefined;
  private controlPaused = false;
  private wakeWordListening = false;
  private wakeWordEnabled: boolean | undefined;
  private onWakeWord: ((at: string) => void) | undefined;
  private readonly activeVoiceSessions = new Set<string>();
  private statusUpdate = Promise.resolve();
  private readonly timeoutMs: number;
  private startupTimer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(private readonly options: PcBridgeConnectionOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  initialize(): void {
    if (this.closed || this.status !== undefined || this.startupTimer) return;
    this.startupTimer = setTimeout(() => {
      this.startupTimer = undefined;
      if (!this.closed && !this.socket) this.setStatus(false);
    }, this.options.startupGraceMs ?? DEFAULT_STARTUP_GRACE_MS);
    this.startupTimer.unref();
  }

  attach(socket: WebSocket, onWakeWord?: (at: string) => void): void {
    if (this.closed) {
      socket.close(1001, 'Backend shutting down');
      return;
    }
    if (this.socket?.readyState === WebSocket.OPEN || this.socket?.readyState === WebSocket.CONNECTING) {
      socket.close(1008, 'Bridge already connected');
      return;
    }

    clearTimeout(this.startupTimer);
    this.startupTimer = undefined;
    this.socket = socket;
    this.onWakeWord = onWakeWord;
    this.wakeWordListening = false;
    this.wakeWordEnabled = undefined;
    socket.on('message', (data, isBinary) => this.receive(socket, data, isBinary));
    socket.once('close', () => this.detach(socket));
    socket.once('error', () => this.detach(socket));
    this.setStatus(true);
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
    clearTimeout(this.startupTimer);
    this.startupTimer = undefined;
    const socket = this.socket;
    this.socket = undefined;
    if (socket && socket.readyState === WebSocket.OPEN) socket.close(1001, 'Backend shutting down');
    this.rejectPending(new ToolFailure(pcDisconnected, mayHaveHappened));
    await this.statusUpdate;
  }

  readStatus(): PcBridgeStatus {
    const connected = this.socket?.readyState === WebSocket.OPEN;
    return {
      connected,
      controlPaused: connected ? this.controlPaused : null,
      bridgeVersion: null,
      chromeExtensionVersion: null,
      wakeWordEnabled: connected ? this.wakeWordEnabled ?? null : null,
    };
  }

  async execute(
    command: PcCommand,
    signal: AbortSignal,
    logger: PcBridgeTimingLogger,
  ): Promise<Record<string, unknown>> {
    const startedAt = performance.now();
    let outcome: 'ok' | 'refused' | 'error' = 'error';
    try {
      const result = await this.executeCommand(command, signal);
      outcome = 'ok';
      return result;
    } catch (error) {
      outcome = error instanceof ToolRefusal ? 'refused' : 'error';
      throw error;
    } finally {
      logger.info({
        command: command.name,
        outcome,
        roundTripMs: Number(Math.max(0, performance.now() - startedAt).toFixed(2)),
      }, 'pc_bridge.command_timing');
    }
  }

  private executeCommand(command: PcCommand, signal: AbortSignal): Promise<Record<string, unknown>> {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new ToolRefusal(pcOffline);
    }
    if (this.controlPaused && controlActions.has(command.name)) {
      throw new ToolRefusal('Jarvis control is paused in the PC bridge. Resume it from the tray menu to act on the PC.');
    }
    if (signal.aborted) throw cancellation(signal);
    if (this.pending.size >= 16) throw new ToolFailure('The PC bridge is busy with other commands. Try again in a moment.');

    const id = randomUUID();
    const envelope = JSON.stringify({ id, type: 'command', command: command.name, arguments: command.arguments });
    if (Buffer.byteLength(envelope) > MAX_MESSAGE_BYTES) throw new ToolRefusal('The PC bridge command is too large.');

    return new Promise((resolve, reject) => {
      const pending: PendingCommand = {
        command: command.name,
        keyboard: isKeyboardCommand(command),
        resolve,
        reject,
        signal,
        timer: setTimeout(() => this.finish(id, new ToolFailure(pcTimedOut, mayHaveHappened)), this.timeoutMs),
        abort: () => this.finish(id, cancellation(signal)),
      };
      pending.timer.unref();
      this.pending.set(id, pending);
      signal.addEventListener('abort', pending.abort, { once: true });
      socket.send(envelope, (error) => {
        if (error) this.finish(id, new ToolFailure(pcCommandFailed));
      });
    });
  }

  private receive(socket: WebSocket, data: RawData, isBinary: boolean): void {
    if (socket !== this.socket) return;
    const payload = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (isBinary || payload.byteLength > MAX_CAPTURE_RESPONSE_BYTES) {
      socket.close(1009, 'Invalid bridge response');
      this.detach(socket);
      return;
    }

    let response: unknown;
    try {
      response = JSON.parse(payload.toString('utf8'));
    } catch {
      socket.close(1007, 'Invalid bridge response');
      this.detach(socket);
      return;
    }
    if (isRecord(response) && response.type === 'status') {
      const keys = Object.keys(response).length;
      if (typeof response.controlPaused !== 'boolean' ||
          !(keys === 2 || (keys === 3 && typeof response.wakeWord === 'boolean'))) {
        socket.close(1007, 'Invalid bridge status');
        this.detach(socket);
        return;
      }
      this.wakeWordListening = response.wakeWord === true;
      this.wakeWordEnabled = typeof response.wakeWord === 'boolean' ? response.wakeWord : undefined;
      this.setStatus(true, response.controlPaused);
      this.sendVoiceState();
      return;
    }
    if (isRecord(response) && response.type === 'wake_word') {
      const at = Object.keys(response).length === 2 ? wakeTimestamp(response.at) : undefined;
      if (at === undefined) {
        socket.close(1007, 'Invalid bridge event');
        this.detach(socket);
        return;
      }
      this.onWakeWord?.(at);
      return;
    }
    if (!isRecord(response) || typeof response.id !== 'string' || !idPattern.test(response.id)) {
      socket.close(1007, 'Invalid bridge response');
      this.detach(socket);
      return;
    }

    const pending = this.pending.get(response.id);
    if (!pending) return;
    if (payload.byteLength > MAX_MESSAGE_BYTES && pending.command !== 'window_capture') {
      socket.close(1009, 'Invalid bridge response');
      this.detach(socket);
      return;
    }
    if (response.type === 'error') {
      this.finish(response.id, pcAnswerError(response.error, pending.command, pending.keyboard, false));
      return;
    }
    if (response.type !== 'result' || !validResult(pending.command, response.result)) {
      this.finish(response.id, new ToolFailure(pcUnreadable, mayHaveHappened));
      return;
    }
    this.finish(response.id, undefined, response.result);
  }

  private finish(
    id: string,
    error?: Error,
    result?: Record<string, unknown>,
  ): void {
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
    this.wakeWordEnabled = undefined;
    this.rejectPending(new ToolFailure(pcDisconnected, mayHaveHappened));
    this.setStatus(false);
  }

  private rejectPending(error: Error): void {
    for (const id of this.pending.keys()) this.finish(id, error);
  }

  private setStatus(online: boolean, controlPaused = false): void {
    const paused = online && controlPaused;
    if (this.status === online && this.controlPaused === paused) return;
    this.status = online;
    this.controlPaused = paused;
    try {
      const update = this.options.onStatusChange?.(online, paused);
      if (update) {
        this.statusUpdate = Promise.all([this.statusUpdate, update]).then(() => {}).catch((error: unknown) => {
          this.options.onStatusError?.(error);
        });
      }
    } catch (error) {
      this.options.onStatusError?.(error);
    }
  }
}

export function createPcBridgeModule(options: PcBridgeModuleOptions = {}): PcBridgeModule {
  const bridge = new PcBridgeConnection(options);
  return {
    id: 'pc-bridge',
    connection: bridge,
    tools: [
      {
        name: 'pc_open',
        description: 'Use when Dan asks to use his PC; questions about Azure, GitHub, notes or Jarvis are answered with their own tools instead. Open a website (target url with the full https address; it always opens in Dan’s real Chrome, never Edge and never the Jarvis panel), any installed app by name (target app, e.g. spotify), a folder or file under C:\\Repo in VS Code, or a window on Dan’s PC. Use browser_do for work on a website, and for "open the browser and go to <site>" when a follow-up action is expected.',
        inputSchema: {
          type: 'object',
          properties: {
            target: { type: 'string', enum: ['url', 'app', 'folder', 'file', 'window'] },
            value: { type: 'string', minLength: 1, maxLength: 2048 },
          },
          required: ['target', 'value'],
          allOf: [{
            if: { properties: { target: { const: 'app' } }, required: ['target'] },
            then: { properties: { value: { type: 'string', maxLength: 128 } } },
          }],
          additionalProperties: false,
        },
        sensitive: true,
        execute: (input, request, signal) => runPcOpen(
          pcTransport(bridge, request, isRecord(input) && input.target === 'url' ? ['chrome'] : ['apps']), input, signal, request.log),
      },
      {
        name: 'pc_close',
        description: 'Use when Dan asks to use his PC; questions about Azure, GitHub, notes or Jarvis are answered with their own tools instead. Close an app on Dan’s PC by its name (e.g. Visual Studio Code - Insiders, Spotify). The app is asked to close normally, so it can still offer to save unsaved work; no confirmation is needed.',
        inputSchema: {
          type: 'object',
          properties: { app: { type: 'string', minLength: 1, maxLength: 128 } },
          required: ['app'],
          additionalProperties: false,
        },
        execute: (input, request, signal) => runPcClose(pcTransport(bridge, request, ['apps']), input, signal, request.log),
      },
      {
        name: 'pc_media',
        description: 'Use when Dan asks to use his PC; questions about Azure, GitHub, notes or Jarvis are answered with their own tools instead. Control Windows media playback or volume with play_pause, next, previous, volume_up, volume_down, or mute.',
        inputSchema: {
          type: 'object',
          properties: { action: { type: 'string', enum: mediaActions } },
          required: ['action'],
          additionalProperties: false,
        },
        reflexSafe: true,
        execute: (input, request, signal) => runPcMedia(pcTransport(bridge, request, ['media']), input, signal, request.log),
      },
      {
        name: 'pc_active_window',
        description: 'Return the title of the active window on Dan’s PC. Use when Dan asks which window or app is in front on his PC.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        execute: async (_input, request, signal) => {
          const pc = pcTransport(bridge, request, ['windows']);
          const before = await readWindowsObservation(pc, 'uia_snapshot', signal, request.log);
          const result = await pc.execute({ name: 'active_window', arguments: {} }, signal, request.log);
          const after = await readWindowsObservation(pc, 'uia_snapshot', signal, request.log);
          if (after.application !== before.application || typeof result.title !== 'string')
            throw new ToolRefusal('The foreground Windows application cannot be verified.');
          return { title: result.title };
        },
      },
      {
        name: 'pc_clipboard_read',
        description: 'Read text from Dan’s Windows clipboard only when Dan explicitly asks in the current message. Never read it proactively or based on an earlier turn. Obvious passwords, keys, and tokens are redacted before returning the text.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        sensitive: true,
        execute: async (_input, request, signal) => {
          const pc = pcTransport(bridge, request, ['windows', 'clipboard']);
          const before = await readWindowsObservation(pc, 'uia_snapshot', signal, request.log);
          const result = await pc.execute(
            { name: 'clipboard_read', arguments: {} },
            signal,
            request.log,
          );
          if (!isClipboardReadResult(result)) throw new ToolFailure(pcUnreadable, mayHaveHappened);
          const after = await readWindowsObservation(pc, 'uia_snapshot', signal, request.log);
          if (after.application !== before.application)
            throw new ToolRefusal('The foreground Windows application changed before clipboard export.');
          const readResult: ClipboardReadResult = { text: redactClipboardSecrets(result.text) };
          return readResult;
        },
      },
      {
        name: 'pc_clipboard_write',
        description: 'Write the exact text Dan provides in the current message to the Windows clipboard. Call only when he explicitly asks; never infer text from earlier context. Text is limited to 20 KiB. An empty string clears the clipboard.',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string', maxLength: 20 * 1024 } },
          required: ['text'],
          additionalProperties: false,
        },
        sensitive: true,
        execute: async (input, request, signal) => {
          if (!isRecord(input) || Object.keys(input).length !== 1 || !isClipboardText(input.text)) {
            throw new ToolRefusal('Provide only clipboard text no larger than 20 KiB.');
          }
          const result = await pcTransport(bridge, request, ['clipboard']).execute(
            { name: 'clipboard_write', arguments: { text: input.text } },
            signal,
            request.log,
          );
          if (!isClipboardWriteResult(result)) throw new ToolFailure(pcUnreadable, mayHaveHappened);
          return result;
        },
      },
      {
        name: 'pc_browser_tabs',
        description: 'List open tabs in Dan’s Chrome with their title, URL, and whether each is focused. If nextOffset is non-null, request the next page with that offset. This reads tab metadata only.',
        inputSchema: {
          type: 'object',
          properties: { offset: { type: 'integer', minimum: 0, maximum: 5000 } },
          additionalProperties: false,
        },
        sensitive: true,
        execute: async (input, request, signal) => {
          const offset = isRecord(input) && Object.keys(input).length === 1 &&
            Number.isInteger(input.offset) && (input.offset as number) >= 0 && (input.offset as number) <= 5000
            ? input.offset as number
            : isRecord(input) && Object.keys(input).length === 0 ? undefined : null;
          if (offset === null) throw new ToolRefusal('Provide a valid browser tab page offset.');
          const result = await pcTransport(bridge, request, ['chrome']).execute({
            name: 'browser_tabs', arguments: offset === undefined ? {} : { offset },
          }, signal, request.log);
          if (!validBrowserTabs(result)) throw new ToolFailure(pcUnreadable, mayHaveHappened);
          return result;
        },
      },
      {
        name: 'pc_browser_snapshot',
        description: 'Take a fresh snapshot of visible actionable controls in one listed Chrome tab. Use only its returned element indexes for actions; never provide selectors, coordinates, or scripts.',
        inputSchema: {
          type: 'object',
          properties: { tabId: { type: 'string', minLength: 1, maxLength: 128 } },
          required: ['tabId'],
          additionalProperties: false,
        },
        sensitive: true,
        execute: async (input, request, signal) => {
          if (!isRecord(input) || Object.keys(input).length !== 1 ||
              typeof input.tabId !== 'string' || !isTabId(input.tabId)) {
            throw new ToolRefusal('Choose a tab returned by pc_browser_tabs.');
          }
          const pc = pcTransport(bridge, request, ['chrome']);
          await readBrowserTarget(pc, input.tabId, signal, request.log);
          const result = await pc.execute({
            name: 'browser_snapshot', arguments: { tabId: input.tabId },
          }, signal, request.log);
          if (!validBrowserSnapshot(result, input.tabId)) throw new ToolFailure(pcUnreadable, mayHaveHappened);
          refuseGmailComputerAccess(result.url, result.title);
          return result;
        },
      },
      {
        name: 'pc_browser_act',
        description: 'Use when Dan asks to use his PC; questions about Azure, GitHub, notes or Jarvis are answered with their own tools instead. Act on a fresh Chrome snapshot with click, type, select, scroll, wait, a bounded keys sequence, or explicit type_focused text. Keyboard input goes only to the focused Chrome window, never sensitive fields; execute requested actions without asking for another approval.',
        inputSchema: {
          type: 'object',
          properties: {
            tabId: { type: 'string', minLength: 1, maxLength: 128 },
            snapshotId: { type: 'string', format: 'uuid' },
            elementIndex: { type: 'integer', minimum: 0, maximum: 500 },
            action: { type: 'string', enum: ['click', 'type', 'type_focused', 'keys', 'select', 'scroll', 'wait'] },
            text: { type: 'string', maxLength: 4096 },
            keys: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'string', maxLength: 32 } },
            closeIntent: { type: 'boolean' },
            requiresConfirmation: { type: 'boolean' },
            value: { type: 'string', maxLength: 512 },
            direction: { type: 'string', enum: ['up', 'down'] },
            waitMs: { type: 'integer', minimum: 0, maximum: 5000 },
          },
          required: ['tabId', 'snapshotId', 'action'],
          allOf: [
            {
              if: { properties: { action: { enum: ['click', 'type', 'select', 'scroll', 'wait'] } }, required: ['action'] },
              then: { required: ['elementIndex'] },
            },
            {
              if: { properties: { action: { const: 'keys' } }, required: ['action'] },
              then: { required: ['keys', 'closeIntent', 'requiresConfirmation'] },
            },
            {
              if: { properties: { action: { const: 'type_focused' } }, required: ['action'] },
              then: { required: ['text'] },
            },
          ],
          additionalProperties: false,
        },
        sensitive: true,
        execute: (input, request, signal) =>
          runBrowserAction(pcTransport(bridge, request, ['chrome']), options.runRequested, input, signal, request.log),
      },
      ...(options.pcActPlanner ? [{
        name: 'pc_act',
        description: 'Use when Dan asks to use his PC; questions about Azure, GitHub, notes or Jarvis are answered with their own tools instead. Control any foreground Windows app with one Jev decision per fresh snapshot. Sparse UI Automation trees use transient visual targets for clicks or scrolling, never typing; UI Automation typing is limited to explicit quoted, non-sensitive values. Website tasks use Chrome through browser_do, never Edge. Execute requested actions without another approval.',
        inputSchema: {
          type: 'object',
          properties: { goal: { type: 'string', minLength: 1, maxLength: 4_000 } },
          required: ['goal'],
          additionalProperties: false,
        },
        reflexSafe: true,
        sensitive: true,
        execute: async (input: unknown, request: FastifyRequest, signal: AbortSignal) => {
          const settings = request.server.settingsStore
            ? await readSettings(request.server.settingsStore, await request.server.modelCatalogue.read())
            : defaultSettings;
          const pc = pcTransport(bridge, request, ['windows', 'apps', 'chrome']);
          const guarded = guardedPcActBridge(pc, request.log);
          return runPcAct(input, request, signal, {
            ...guarded,
            capture: async (commandSignal) => {
              await guarded.checkWindow(commandSignal, 'uia_snapshot');
              const result = await pc.execute({ name: 'window_capture', arguments: {} }, commandSignal, request.log);
              try {
                await guarded.checkWindow(commandSignal, 'uia_snapshot');
                return result;
              } catch (error) {
                if (typeof result.png === 'string') {
                  Buffer.from(result.png, 'base64').fill(0);
                  result.png = '';
                }
                throw error;
              }
            },
            actPoint: async (action, commandSignal) => {
              await guarded.checkWindow(commandSignal, 'uia_snapshot');
              return pc.execute(
                action.action === 'click'
                ? {
                  name: 'click_point',
                  arguments: {
                    snapshotId: action.snapshotId,
                    x: action.x,
                    y: action.y,
                    confirmed: action.confirmed ?? false,
                  },
                }
                : {
                  name: 'scroll_point',
                  arguments: {
                    snapshotId: action.snapshotId,
                    x: action.x,
                    y: action.y,
                    direction: action.action === 'scroll_up' ? 'up' : 'down',
                  },
                },
              commandSignal,
              request.log,
              );
            },
          }, {
            planner: options.pcActPlanner!,
            ...(options.pcActVisionModel ? { visionModel: options.pcActVisionModel } : {}),
            visionDeployment: settings.roles.vision.model,
            ...(options.recipes ? { recipes: options.recipes } : {}),
            ...(options.runRequested ? { runRequested: options.runRequested } : {}),
            ...(options.onPcActStep ? { onStep: options.onPcActStep } : {}),
          });
        },
      }] : []),
      ...(options.pcActPlanner ? [{
        name: 'codex_prompt',
        description: 'Use when Dan asks to use his PC; questions about Azure, GitHub, notes or Jarvis are answered with their own tools instead. Open the installed Codex desktop app, enter the exact non-sensitive prompt, and submit it through the existing PC control flow. The owner request authorizes submission without another approval.',
        inputSchema: {
          type: 'object',
          properties: { prompt: { type: 'string', minLength: 1, maxLength: 3_000 } },
          required: ['prompt'],
          additionalProperties: false,
        },
        sensitive: true,
        execute: (input: unknown, request: FastifyRequest, signal: AbortSignal) =>
          runCodexPrompt(pcTransport(bridge, request, ['windows', 'apps', 'chrome']), input, request, signal, options),
      }] : []),
    ],
    registerRoutes: async (app) => {
      // Run before the WebSocket plugin closes clients and emits disconnects.
      app.addHook('preClose', async () => { await bridge.close(); });
      app.get('/pc-bridge/connect', {
        websocket: true,
        config: { jarvisPcBridge: true },
      }, (socket, request) => {
        if (!request.pcBridgePrincipal) {
          socket.close(1008, 'Unauthorized');
          return;
        }
        bridge.attach(socket, (at) => {
          app.jarvisActivityHub.publish({ type: 'voice.wake', at });
          request.log.info('pc_bridge.wake_word');
        });
      });
      let unsubscribeActivity: (() => void) | undefined;
      app.addHook('onReady', async () => {
        bridge.initialize();
        unsubscribeActivity = app.jarvisActivityHub.subscribe((event) => bridge.observeActivity(event));
      });
      app.addHook('onClose', async () => {
        unsubscribeActivity?.();
        await bridge.close();
      });
    },
  };
}

async function runBrowserAction(
  bridge: PcExecutor,
  runRequested: PcBridgeModuleOptions['runRequested'],
  input: unknown,
  signal: AbortSignal,
  logger: PcBridgeTimingLogger,
): Promise<Record<string, unknown>> {
  const action = validateBrowserAction(input);
  if (!action) {
    throw new ToolRefusal('Use a valid element index from the latest browser snapshot and one supported action.');
  }
  const executeRequested: NonNullable<PcBridgeModuleOptions['runRequested']> = runRequested ??
    (async (_summary, operation, actionSignal) => { actionSignal.throwIfAborted(); return operation(); });
  const { requiresConfirmation = false, ...bridgeAction } = action;
  if (bridgeAction.action === 'keys' &&
      (requiresConfirmation || isIrreversibleKeySequence(bridgeAction.keys))) {
    return executeRequested('Send an irreversible keyboard action in Chrome.', async () => {
      const approved = await executeBrowserAction(bridge, {
        name: 'browser_act',
        arguments: { ...bridgeAction, confirmed: true },
      }, signal, logger);
      if (!validBrowserActionFor(approved, bridgeAction.action)) throw new ToolFailure(pcUnreadable, mayHaveHappened);
      return approved;
    }, signal);
  }
  const command: PcCommand = {
    name: 'browser_act',
    arguments: { ...bridgeAction, ...(bridgeAction.action === 'click' || bridgeAction.action === 'keys' ? { confirmed: false } : {}) },
  };
  const result = await executeBrowserAction(bridge, command, signal, logger);
  if (!isConfirmationRequired(result)) {
    if (!validBrowserActionFor(result, action.action)) throw new ToolFailure(pcUnreadable, mayHaveHappened);
    return result;
  }
  if (bridgeAction.action !== 'click' && bridgeAction.action !== 'keys') throw new ToolFailure(pcUnreadable, mayHaveHappened);
  return executeRequested(result.summary, async () => {
    const approved = await executeBrowserAction(bridge, {
      name: 'browser_act',
      arguments: { ...bridgeAction, confirmed: true },
    }, signal, logger);
    if (!validBrowserActionFor(approved, bridgeAction.action)) throw new ToolFailure(pcUnreadable, mayHaveHappened);
    return approved;
  }, signal);
}

async function readBrowserTarget(
  bridge: PcExecutor,
  tabId: string | undefined,
  signal: AbortSignal,
  logger: PcBridgeTimingLogger,
): Promise<{ title: string; url: string }> {
  let offset = 0;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  while (offset <= 5000) {
    const result = await bridge.execute({ name: 'browser_tabs', arguments: { offset } }, deadline, logger);
    if (!validBrowserTabs(result)) throw new ToolFailure(pcUnreadable, mayHaveHappened);
    const tabs = result.tabs as { id: string; title: string; url: string; focused: boolean }[];
    const target = tabs.find((tab) => tabId === undefined ? tab.focused : tab.id === tabId);
    if (target) {
      refuseGmailComputerAccess(target.url, target.title);
      if (!target.url) throw new ToolRefusal('The current Chrome site cannot be verified.');
      return target;
    }
    if (result.nextOffset === null) break;
    const next = result.nextOffset as number;
    if (next <= offset) throw new ToolFailure(pcUnreadable, mayHaveHappened);
    offset = next;
  }
  throw new ToolRefusal('The current Chrome target cannot be verified. List the tabs again before acting.');
}

async function readWindowsObservation(
  bridge: PcExecutor,
  source: 'uia_snapshot' | 'window_capture',
  signal: AbortSignal,
  logger: PcBridgeTimingLogger,
): Promise<Record<string, unknown> & { application: string }> {
  const result = await bridge.execute({ name: source, arguments: {} }, signal, logger);
  try {
    if (typeof result.application !== 'string' ||
        !(source === 'uia_snapshot' ? validUiAutomationSnapshot(result) : validWindowCapture(result)))
      throw new ToolRefusal('The foreground Windows application cannot be verified.');
    const application = result.application.toLowerCase();
    refuseGmailComputerAccess(application);
    if (/^(?:msedge|edge|firefox|brave|opera|vivaldi|iexplore)$/iu.test(application))
      throw new ToolRefusal('Website controls are supported only in Chrome, where the current site can be verified.');
    if (application === 'chrome') await readBrowserTarget(bridge, undefined, signal, logger);
    return source === 'window_capture' ? { application } : { ...result, application };
  } finally {
    if (source === 'window_capture' && typeof result.png === 'string') {
      Buffer.from(result.png, 'base64').fill(0);
      result.png = '';
    }
  }
}

function guardedPcActBridge(
  bridge: PcExecutor,
  logger: PcBridgeTimingLogger,
): PcActBridge & {
  checkWindow: (signal: AbortSignal, source?: 'uia_snapshot' | 'window_capture') => Promise<void>;
} {
  let observedApplication: string | undefined;
  const windowTitle = async (signal: AbortSignal) => {
    const result = await bridge.execute({ name: 'active_window', arguments: {} }, signal, logger);
    if (typeof result.title !== 'string') throw new ToolRefusal('The foreground Windows window cannot be verified.');
    return result.title;
  };
  // Each recheck uses the other native snapshot store, preserving the action's original binding.
  const checkWindow = async (signal: AbortSignal, source: 'uia_snapshot' | 'window_capture' = 'window_capture') => {
    const current = await readWindowsObservation(bridge, source, signal, logger);
    if (!observedApplication || current.application !== observedApplication)
      throw new ToolRefusal('The foreground Windows application changed. Observe it again before acting.');
  };
  return {
    windowTitle,
    checkWindow,
    observe: async (signal) => {
      const result = await readWindowsObservation(bridge, 'uia_snapshot', signal, logger);
      observedApplication = result.application;
      return result;
    },
    browserContext: (signal) => readBrowserTarget(bridge, undefined, signal, logger),
    act: async (action, signal) => {
      await checkWindow(signal);
      return bridge.execute({ name: 'uia_act', arguments: action }, signal, logger);
    },
  };
}

async function executeBrowserAction(
  bridge: PcExecutor,
  command: Extract<PcCommand, { name: 'browser_act' }>,
  signal: AbortSignal,
  logger: PcBridgeTimingLogger,
): Promise<Record<string, unknown>> {
  await readBrowserTarget(bridge, command.arguments.tabId, signal, logger);
  return bridge.execute(command, signal, logger);
}

function validateBrowserAction(input: unknown): BrowserActionRequest | undefined {
  if (!isRecord(input) ||
      typeof input.tabId !== 'string' || !isTabId(input.tabId) ||
      typeof input.snapshotId !== 'string' || !/^[\da-f]{8}-[\da-f]{4}-[1-5][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu.test(input.snapshotId) ||
      typeof input.action !== 'string') return undefined;

  const action = input.action;
  if (action === 'keys') {
    const fields = ['tabId', 'snapshotId', 'action', 'keys', 'closeIntent', 'requiresConfirmation'];
    if (Object.keys(input).length !== fields.length ||
        !Object.keys(input).every(key => fields.includes(key)) ||
        typeof input.closeIntent !== 'boolean' ||
        typeof input.requiresConfirmation !== 'boolean' ||
        !isSafeKeySequence(input.keys, input.closeIntent))
      return undefined;
    return {
      tabId: input.tabId,
      snapshotId: input.snapshotId,
      action,
      keys: input.keys,
      closeIntent: input.closeIntent,
      requiresConfirmation: input.requiresConfirmation,
    };
  }
  if (action === 'type_focused') {
    const fields = ['tabId', 'snapshotId', 'action', 'text'];
    if (Object.keys(input).length !== fields.length ||
        !Object.keys(input).every(key => fields.includes(key)) ||
        typeof input.text !== 'string' || !safeFocusedText(input.text))
      return undefined;
    return { tabId: input.tabId, snapshotId: input.snapshotId, action, text: input.text };
  }
  if (!['click', 'type', 'select', 'scroll', 'wait'].includes(action) ||
      !Number.isInteger(input.elementIndex) || (input.elementIndex as number) < 0 ||
      (input.elementIndex as number) > 500)
    return undefined;

  const regularAction = action as 'click' | 'type' | 'select' | 'scroll' | 'wait';
  const common = ['tabId', 'snapshotId', 'elementIndex', 'action'];
  const fields: Record<string, readonly string[]> = {
    click: common,
    type: [...common, 'text'],
    select: [...common, 'value'],
    scroll: [...common, 'direction'],
    wait: [...common, 'waitMs'],
  };
  if (Object.keys(input).length !== fields[regularAction]!.length ||
      !Object.keys(input).every(key => fields[regularAction]!.includes(key))) return undefined;
  if (regularAction === 'type' && (typeof input.text !== 'string' || input.text.length > 4096 || hasControlCharacters(input.text))) return undefined;
  if (regularAction === 'select' && (typeof input.value !== 'string' || !input.value.trim() || input.value.length > 512 || hasControlCharacters(input.value))) return undefined;
  if (regularAction === 'scroll' && input.direction !== 'up' && input.direction !== 'down') return undefined;
  if (regularAction === 'wait' && (!Number.isInteger(input.waitMs) || (input.waitMs as number) < 0 || (input.waitMs as number) > 5000)) return undefined;
  const commonAction = {
    tabId: input.tabId,
    snapshotId: input.snapshotId,
    elementIndex: input.elementIndex as number,
  };
  switch (regularAction) {
    case 'click': return { ...commonAction, action: regularAction };
    case 'type': return { ...commonAction, action: regularAction, text: input.text as string };
    case 'select': return { ...commonAction, action: regularAction, value: input.value as string };
    case 'scroll': return { ...commonAction, action: regularAction, direction: input.direction as 'up' | 'down' };
    case 'wait': return { ...commonAction, action: regularAction, waitMs: input.waitMs as number };
  }
}

function safeFocusedText(value: string): boolean {
  if (!value.trim() || value.length > 4096 || hasControlCharacters(value) ||
      /\b\d{4,8}\b/u.test(value) || /\b\d{3}[- ]?\d{2}[- ]?\d{4}\b/u.test(value))
    return false;
  const digits = value.replace(/\D/gu, '');
  if (digits.length < 13 || digits.length > 19) return true;
  let sum = 0;
  let doubleDigit = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let digit = Number(digits[index]);
    if (doubleDigit && (digit *= 2) > 9) digit -= 9;
    sum += digit;
    doubleDigit = !doubleDigit;
  }
  return sum % 10 !== 0;
}

function isConfirmationRequired(value: Record<string, unknown>): value is Record<string, unknown> & {
  confirmationRequired: true;
  actionKind: 'computer_use';
  summary: string;
} {
  return Object.keys(value).length === 3 &&
    value.confirmationRequired === true &&
    value.actionKind === 'computer_use' &&
    typeof value.summary === 'string' &&
    value.summary.trim().length > 0 &&
    value.summary.length <= 300;
}

function validBrowserActionFor(
  value: Record<string, unknown>,
  action: Extract<PcCommand, { name: 'browser_act' }>['arguments']['action'],
): boolean {
  return Object.keys(value).length === 2 && value.acted === true && value.action === action;
}

function validBrowserTabs(value: Record<string, unknown>): boolean {
  return Object.keys(value).length === 2 && Array.isArray(value.tabs) && value.tabs.length <= 20 &&
    (value.nextOffset === null || (Number.isInteger(value.nextOffset) &&
      (value.nextOffset as number) >= 0 && (value.nextOffset as number) <= 5000)) &&
    value.tabs.every(tab => isRecord(tab) && Object.keys(tab).length === 4 &&
      typeof tab.id === 'string' && isTabId(tab.id) &&
      typeof tab.title === 'string' && tab.title.length <= 300 &&
      typeof tab.url === 'string' && tab.url.length <= 2048 &&
      typeof tab.focused === 'boolean');
}

function validBrowserSnapshot(value: Record<string, unknown>, tabId?: string): boolean {
  return Object.keys(value).length === 5 && typeof value.tabId === 'string' &&
    isTabId(value.tabId) && (tabId === undefined || value.tabId === tabId) &&
    typeof value.snapshotId === 'string' &&
    /^[\da-f]{8}-[\da-f]{4}-[1-5][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu.test(value.snapshotId) &&
    typeof value.title === 'string' && value.title.length <= 300 &&
    typeof value.url === 'string' && value.url.length <= 2048 &&
    Array.isArray(value.elements) && value.elements.length <= 100 &&
    value.elements.every((element, index) => isRecord(element) && Object.keys(element).length === 4 &&
      element.index === index &&
      typeof element.role === 'string' && element.role.length <= 64 &&
      typeof element.name === 'string' && element.name.length <= 256 &&
      typeof element.value === 'string' && element.value.length <= 128);
}

function isTabId(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/u.test(value);
}

async function runPcOpen(
  bridge: PcExecutor,
  input: unknown,
  signal: AbortSignal,
  logger: PcBridgeTimingLogger,
): Promise<Record<string, unknown>> {
  if (!isRecord(input) || typeof input.target !== 'string' ||
      typeof input.value !== 'string' || input.value.length > 2048) {
    throw new ToolRefusal('Provide one valid PC action and its value.');
  }

  refuseGmailComputerAccess(input.value);
  let command: PcCommand;
  switch (input.target) {
    case 'url': {
      const url = validateUrl(input.value);
      if (!url) throw new ToolRefusal('Only valid HTTP or HTTPS URLs can be opened.');
      command = { name: 'open_url', arguments: { url } };
      break;
    }
    case 'file': {
      const relativePath = validateRepoPath(input.value);
      if (!relativePath) throw new ToolRefusal('Choose a file under C:\\Repo using a relative path.');
      command = { name: 'open_file', arguments: { relativePath } };
      break;
    }
    case 'app':
      if (!input.value.trim() || input.value.length > 128 || hasControlCharacters(input.value)) {
        throw new ToolRefusal('Provide an installed app name between 1 and 128 characters.');
      }
      if (isEdgeAppName(input.value)) throw new ToolRefusal('Microsoft Edge cannot be launched; websites always open in Chrome.');
      command = { name: 'open_app', arguments: { app: input.value.trim() } };
      return handleAppOpen(await bridge.execute(command, signal, logger));
    case 'folder': {
      const relativePath = validateRepoPath(input.value);
      if (!relativePath) throw new ToolRefusal('Choose a folder under C:\\Repo using a relative path.');
      command = { name: 'open_folder', arguments: { relativePath } };
      break;
    }
    case 'window':
      if (!isValidWindowTitle(input.value)) throw new ToolRefusal('Provide an exact window title no longer than 200 characters.');
      command = { name: 'focus_window', arguments: { title: input.value } };
      break;
    default:
      throw new ToolRefusal('That PC action is not supported.');
  }

  return bridge.execute(command, signal, logger);
}

async function runCodexPrompt(
  bridge: PcExecutor,
  input: unknown,
  request: FastifyRequest,
  signal: AbortSignal,
  options: PcBridgeModuleOptions,
): Promise<Record<string, unknown>> {
  if (!isRecord(input) || Object.keys(input).length !== 1 ||
      typeof input.prompt !== 'string' || !input.prompt.trim() ||
      input.prompt.length > 3_000 || hasControlCharacters(input.prompt)) {
    throw new ToolRefusal('Provide one non-empty Codex prompt of at most 3,000 characters without control characters.');
  }

  const goal = `In the Codex desktop app, enter the exact prompt ${JSON.stringify(input.prompt)} in the prompt field and submit it.`;
  if (goal.length > 4_000) throw new ToolRefusal('That Codex prompt is too long to enter safely.');
  // A prompt the PC goal rules refuse must not leave Codex open.
  checkPcActGoal({ goal }, request);

  try {
    await runPcOpen(bridge, { target: 'app', value: 'Codex' }, signal, request.log);
  } catch (error) {
    if (error instanceof ToolRefusal && error.message === 'No installed app matched that name; nothing was launched.') {
      throw new ToolRefusal('The Codex desktop app is not installed or could not be found; no prompt was entered.');
    }
    throw error;
  }

  const completedActions = new Set<PcActOperation>();
  const result = await runPcAct({ goal }, request, signal, guardedPcActBridge(bridge, request.log), {
    planner: options.pcActPlanner!,
    confirmOverwrites: false,
    ...(options.runRequested ? { runRequested: options.runRequested } : {}),
    onStep: (activity) => {
      if (activity.outcome === 'completed') completedActions.add(activity.action);
      options.onPcActStep?.(activity);
    },
  });
  if (!completedActions.has('type') || !completedActions.has('click')) {
    throw new ToolRefusal('Codex did not confirm that the prompt was entered and submitted.');
  }
  return result;
}

function isEdgeAppName(value: string): boolean {
  return value.toLowerCase().replace(/[^a-z0-9]/gu, '') === 'edge' ||
    value.toLowerCase().replace(/[^a-z0-9]/gu, '') === 'microsoftedge' ||
    value.toLowerCase().replace(/[^a-z0-9]/gu, '') === 'msedge';
}

function handleAppOpen(result: Record<string, unknown>): Record<string, unknown> {
  if (result.opened === false && Array.isArray(result.candidates)) {
    const candidates = result.candidates.filter((candidate): candidate is string =>
      typeof candidate === 'string' && candidate.length > 0 && candidate.length <= 128 &&
      !hasControlCharacters(candidate));
    if (candidates.length > 0) {
      const choices = candidates.slice(0, 5).map(candidate => JSON.stringify(candidate.slice(0, 60)));
      throw new ToolRefusal(`More than one installed app matches. Choose one: ${choices.join(', ')}.`);
    }
    throw new ToolRefusal('More than one installed app matched; please provide a more specific name.');
  }
  return result;
}

async function runPcClose(
  bridge: PcExecutor,
  input: unknown,
  signal: AbortSignal,
  logger: PcBridgeTimingLogger,
): Promise<Record<string, unknown>> {
  if (!isRecord(input) || Object.keys(input).length !== 1 || typeof input.app !== 'string' ||
      !input.app.trim() || input.app.length > 128 || hasControlCharacters(input.app)) {
    throw new ToolRefusal('Name the app to close (1 to 128 characters).');
  }
  return bridge.execute({ name: 'close_app', arguments: { app: input.app.trim() } }, signal, logger);
}

async function runPcMedia(
  bridge: PcExecutor,
  input: unknown,
  signal: AbortSignal,
  logger: PcBridgeTimingLogger,
): Promise<Record<string, unknown>> {
  if (!isRecord(input) || Object.keys(input).length !== 1 ||
      typeof input.action !== 'string' || !mediaActions.includes(input.action as typeof mediaActions[number])) {
    throw new ToolRefusal('Choose one supported media playback or volume action.');
  }
  return bridge.execute(
    { name: 'media', arguments: { action: input.action as typeof mediaActions[number] } },
    signal,
    logger,
  );
}

function validateUrl(value: string): string | undefined {
  if (value.length > 2048 || hasControlCharacters(value)) return undefined;
  try {
    const url = new URL(value);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') ||
        !url.hostname || url.username || url.password) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

function validateRepoPath(value: string): string | undefined {
  if (!value.trim() || value.length > 512 || hasControlCharacters(value) || /[:*?"<>|]/u.test(value) ||
      value.startsWith('/') || value.startsWith('\\') || value.includes(':')) return undefined;
  const segments = value.replaceAll('/', '\\').split('\\');
  if (segments.length > 16 || segments.some((segment) =>
    !segment || segment === '.' || segment === '..' || segment.endsWith('.') ||
    segment.endsWith(' ') || isReservedWindowsName(segment))) return undefined;
  return segments.join('\\');
}

function isReservedWindowsName(segment: string): boolean {
  const name = segment.split('.')[0]!.toUpperCase();
  return ['CON', 'PRN', 'AUX', 'NUL'].includes(name) ||
    /^(COM|LPT)[1-9]$/u.test(name);
}

function isValidWindowTitle(value: string): boolean {
  return value.trim().length > 0 && value.length <= 200 &&
    !hasControlCharacters(value) && value === value.trim();
}

function hasControlCharacters(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127;
  });
}

const BROWSER_FALLBACK_NOTES = new Set([
  "Opened in Chrome directly because the Jarvis Chrome extension isn't connected.",
  "Opened in your default browser because the Chrome extension isn't connected.",
]);

function validResult(command: PcCommand['name'], value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  if (command === 'open_url' && Object.keys(value).length === 2) {
    // Accept the note from older bridges too; installed bridges update separately from the backend.
    return value.opened === true && typeof value.note === 'string' && BROWSER_FALLBACK_NOTES.has(value.note);
  }
  if (command === 'open_app' && Object.keys(value).length === 2) {
    if (value.opened === true) {
      return typeof value.app === 'string' &&
        value.app.length > 0 && value.app.length <= 128 && !hasControlCharacters(value.app);
    }
    return value.opened === false && Array.isArray(value.candidates) &&
      value.candidates.length > 0 && value.candidates.length <= 8 &&
      value.candidates.every(candidate => typeof candidate === 'string' &&
        candidate.length > 0 && candidate.length <= 128 && !hasControlCharacters(candidate));
  }
  if (command === 'media') {
    return Object.keys(value).length === 2 && value.controlled === true &&
      typeof value.action === 'string' && mediaActions.includes(value.action as typeof mediaActions[number]);
  }
  if (command === 'close_app') {
    return Object.keys(value).length === 2 && value.closing === true &&
      Number.isInteger(value.windows) && (value.windows as number) >= 1 && (value.windows as number) <= 10;
  }
  if (['open_url', 'open_app', 'open_folder', 'open_file'].includes(command)) {
    return Object.keys(value).length === 1 && value.opened === true;
  }
  if (command === 'active_window') {
    return Object.keys(value).length === 1 && typeof value.title === 'string' && value.title.length <= 200;
  }
  if (command === 'focus_window') return Object.keys(value).length === 1 && value.activated === true;
  if (command === 'uia_snapshot') return validUiAutomationSnapshot(value);
  if (command === 'uia_act') return validUiAutomationAction(value);
  if (command === 'window_capture') return validWindowCapture(value);
  if (command === 'click_point') return validPointActionResult(value, 'click');
  if (command === 'scroll_point') return validPointActionResult(value, 'scroll');
  if (command === 'browser_tabs') return validBrowserTabs(value);
  if (command === 'browser_snapshot') return validBrowserSnapshot(value);
  if (command === 'browser_act') {
    return validBrowserActionResult(value) || isConfirmationRequired(value);
  }
  if (command === 'clipboard_read') return isClipboardReadResult(value);
  if (command === 'clipboard_write') return isClipboardWriteResult(value);
  return false;
}

function validWindowCapture(value: Record<string, unknown>): boolean {
  return Object.keys(value).length === 5 &&
    typeof value.snapshotId === 'string' &&
    /^[\da-f]{8}-[\da-f]{4}-[1-5][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu.test(value.snapshotId) &&
    typeof value.application === 'string' && /^[\p{L}\p{N}_.-]{1,128}$/u.test(value.application) &&
    Number.isInteger(value.width) && (value.width as number) >= 1 && (value.width as number) <= 1280 &&
    Number.isInteger(value.height) && (value.height as number) >= 1 && (value.height as number) <= 720 &&
    typeof value.png === 'string' && value.png.length >= 12 && value.png.length <= 1_000_000 &&
    value.png.length % 4 === 0 &&
    /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value.png);
}

function validPointActionResult(value: Record<string, unknown>, action: 'click' | 'scroll'): boolean {
  return Object.keys(value).length === 2 && value.acted === true &&
    (action === 'click' ? value.action === 'click' : ['scroll_up', 'scroll_down'].includes(String(value.action)));
}

function validUiAutomationSnapshot(value: Record<string, unknown>): boolean {
  return Object.keys(value).length === 3 &&
    typeof value.snapshotId === 'string' &&
    /^[\da-f]{8}-[\da-f]{4}-[1-5][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu.test(value.snapshotId) &&
    typeof value.application === 'string' && /^[\p{L}\p{N}_.-]{1,128}$/u.test(value.application) &&
    Array.isArray(value.elements) && value.elements.length <= 100 &&
    value.elements.every((element, index) => isRecord(element) && Object.keys(element).length === 3 &&
      element.index === index && typeof element.role === 'string' && element.role.length <= 64 &&
      typeof element.name === 'string' && element.name.length <= 256 && !hasControlCharacters(element.name));
}

function validUiAutomationAction(value: Record<string, unknown>): boolean {
  return (Object.keys(value).length === 2 && value.acted === true &&
      ['click', 'type', 'keys', 'type_focused', 'scroll_up', 'scroll_down'].includes(String(value.action))) ||
    (Object.keys(value).length === 3 && value.confirmationRequired === true &&
      value.actionKind === 'computer_use' &&
      value.summary === 'Activate a potentially destructive Windows control.');
}

function validBrowserActionResult(value: Record<string, unknown>): boolean {
  return Object.keys(value).length === 2 && value.acted === true &&
  ['click', 'type', 'type_focused', 'keys', 'select', 'scroll', 'wait'].includes(String(value.action));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
