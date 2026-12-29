import { randomUUID } from 'node:crypto';
import { sanitizeManagedProviderCause, type ManagedProviderCause } from '../managed-provider-cause.js';
import { normalizeFoundryProjectEndpoint } from '../voice/realtime-protocol.js';
import type { VisualContext } from './visual-context.js';

export const CHAT_AGENT_PHASES = [
  'chat_history_verification',
  'chat_context',
  'tool_catalogue',
  'settings',
  'turn_context',
  'prompt_build',
  'model_coordination',
  'model_request',
  'model_first_delta',
  'model_to_first_delta',
  'agent_pre_model',
  'agent_first_delta',
  'agent_auth',
  'session_start',
] as const;

export const CHAT_AGENT_DIAGNOSTIC_PHASES = ['model_auth_max', 'model_request_max'] as const;

export type AgentPhaseTimings = Partial<Record<
  (typeof CHAT_AGENT_PHASES)[number] | (typeof CHAT_AGENT_DIAGNOSTIC_PHASES)[number], number
>>;

export interface FoundryAgentSessionTelemetry {
  readonly sessionIdUsed: boolean;
  readonly sessionStartType?: 'cold' | 'warm' | 'resume';
  readonly platformMs?: number;
  readonly provisioningMs?: number;
  readonly containerMs?: number;
  readonly agentMs?: number;
  readonly fallbackReason?: `http_${number}`;
}

export interface ConversationAgentInput {
  readonly messageId: string;
  readonly requestId?: string;
  readonly sessionId?: string;
  readonly agentSessionId?: string;
  readonly turnId?: string;
  readonly text: string;
  /** Set by the voice relay on the PI engine: the reply is spoken aloud, so the agent keeps it short and plain. */
  readonly channel?: 'voice';
  readonly voiceSurface?: 'carplay';
  readonly windowsVoiceTabShared?: boolean;
  /** True only when a typed Windows Chat turn has an explicitly shared embedded browser tab; never carries the grant. */
  readonly windowsTabShared?: boolean;
  readonly windowsSurface?: import('./windows-origin.js').WindowsSurface;
  /** Trusted note: the Decision fast path already acted on this message before the turn started (see core/reflex.ts). */
  readonly fastPathNote?: string;
  /** Where PI keeps the PC window this turn's screen actions act on. Set for a control request handed to PI. */
  readonly pcTurn?: import('../pc/pc-tools.js').PcTurn;
  /** Trusted note: the screen the originating Windows app shows and the visible controls it lists (WorkspaceCommandBroker.windowsScreen). */
  readonly windowsScreen?: string;
  /** Trusted note for a selected-mail turn that has no Windows screen to carry it (the iPhone app). Never mail content or ids. */
  readonly mailNote?: string;
  /** Trusted note: foreground Jarvis UI screen context or a verified reviewed local draft save request for PI. */
  readonly uiNavigationContext?: string;
  readonly smoke?: boolean;
  readonly smokeHistory?: readonly { readonly role: 'user' | 'assistant'; readonly text: string }[];
  readonly smokeApproval?: boolean;
  readonly screenContext?: string;
  readonly visualContext?: VisualContext;
  readonly attachments?: readonly {
    readonly id: string;
    readonly name: string;
    readonly contentType: string;
    readonly size: number;
    readonly status: 'uploaded' | 'ready' | 'failed';
    readonly context: string;
  }[];
  readonly reflexNote?: string;
  readonly homeBriefing?: import('../home/briefing.js').BriefingTurn;
  readonly proactiveContext?: string;
  readonly steering?: boolean;
  readonly onVisualResult?: (result: ConversationVisualResult) => void;
  readonly onAgentPhaseTimings?: (timings: AgentPhaseTimings) => void;
  readonly onAgentSessionTelemetry?: (telemetry: FoundryAgentSessionTelemetry) => void;
  readonly onAgentToolCalls?: (calls: readonly ConversationAgentToolCall[]) => void;
  readonly onToolActivity?: (activity: { readonly state: 'started' | 'finished'; readonly id: string }) => void;
  readonly onWriteReceipts?: (receipts: readonly import('../pi/turns.js').PiTurnWriteOutcome[]) => void;
  /** Told when the turn ends with no text because an attached visual Dan can see is the whole answer. */
  readonly onVisualAnswer?: () => void;
  /**
   * Told once when the turn ends, from the server's own tool ledger and never from a tool having started: whether anything the turn did
   * could have changed something. `false` means every tool that ran was a verified read or none ran, so a retry is safe.
   */
  readonly onEffects?: (possible: boolean) => void;
}

export interface ConversationAgentToolCall {
  readonly name: string;
  readonly operation?: string;
  readonly number?: number;
  readonly page?: string;
  readonly outcome: 'ok' | 'refused' | 'error';
  readonly title?: string;
  readonly capabilities?: readonly string[];
  readonly refusal?: string;
  readonly executed?: boolean;
}

export interface ConversationVisualResult {
  readonly visualPath: 'image' | 'caption';
  readonly visualReason?: string;
  readonly model?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly description?: string;
  readonly captionMs?: number;
}

export interface ConversationAgent {
  stream(input: ConversationAgentInput, authorization: string, signal: AbortSignal): AsyncIterable<ConversationAgentChunk>;
}

export interface ConversationAgentAcknowledgment {
  readonly type: 'acknowledgment' | 'commentary';
  readonly text: string;
}

export type ConversationAgentChunk = string | ConversationAgentAcknowledgment;

const maxStreamBytes = 1024 * 1024;
// Bound connection/setup only. An established stream can contain long-running work.
const connectionTimeoutMs = 210_000;
const maxDiagnosticDurationMs = 600_000;
export const FOUNDRY_AGENT_SCOPE = 'https://ai.azure.com/.default';
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const agentSessionIdPattern = /^[0-9a-f]{32}$/u;
const maxChatSessions = 256;
const chatSessions = new Map<string, string>();

export function createFoundryAgentSessionId(ownerObjectId: string, conversationSessionId: string): string {
  if (!uuidPattern.test(ownerObjectId) || !/^[1-9][0-9]{0,18}$/u.test(conversationSessionId)) {
    throw new TypeError('Foundry chat session identity is invalid');
  }
  const key = `${ownerObjectId.toLowerCase()}:${conversationSessionId}`;
  const id = chatSessions.get(key) ?? randomUUID().replaceAll('-', '');
  chatSessions.delete(key);
  chatSessions.set(key, id);
  if (chatSessions.size > maxChatSessions) chatSessions.delete(chatSessions.keys().next().value!);
  return id;
}

export function parseEvents(buffer: string): { events: { event: string; data: string }[]; pending: string } {
  const frames = buffer.split(/\r?\n\r?\n/u);
  const pending = frames.pop() ?? '';
  const events: { event: string; data: string }[] = [];
  for (const frame of frames) {
    let event = 'message';
    const data: string[] = [];
    for (const line of frame.split(/\r?\n/u)) {
      if (line.startsWith('event:')) {
        event = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        data.push(line.slice(5).trimStart());
      }
    }
    if (data.length > 0) events.push({ event, data: data.join('\n') });
  }
  return { events, pending };
}

export class ChatAgentError extends Error {
  readonly providerCause: ManagedProviderCause | undefined;
  constructor(readonly code: string | undefined, readonly retryAfterMs?: number, providerCause?: unknown) {
    super(code ? `Chat agent failed (${code})` : 'Chat agent failed');
    this.name = 'ChatAgentError';
    this.providerCause = code !== undefined &&
      ['managed_policy_turn_failed', 'managed_policy_setup_failed', 'managed_response_failed'].includes(code)
      ? sanitizeManagedProviderCause(providerCause) : undefined;
  }
}

// Only a short lowercase code from the agent is trusted; anything else (provider text) is dropped.
function errorCode(data: string): string | undefined {
  try {
    const payload: unknown = JSON.parse(data);
    const code = typeof payload === 'object' && payload !== null && 'code' in payload ? payload.code : undefined;
    return typeof code === 'string' && /^[a-z0-9_]{1,64}$/u.test(code) ? code : undefined;
  } catch { return undefined; }
}

const invocationHttpStatuses: readonly number[] = [400, 401, 403, 404, 408, 409, 424, 429, 500, 502, 503, 504];

// Fixed, content-free reasons for failures on the backend side of a hosted-agent call. The report
// allowlist (`chatAgentInvocationReasons` in system-status.ts) must contain every value.
export type ChatAgentInvocationReason =
  | 'agent_auth_unavailable'
  | 'agent_request_failed'
  | 'agent_http_400' | 'agent_http_401' | 'agent_http_403' | 'agent_http_404'
  | 'agent_http_408' | 'agent_http_409' | 'agent_http_424' | 'agent_http_429'
  | 'agent_http_500' | 'agent_http_502' | 'agent_http_503' | 'agent_http_504'
  | 'agent_http_other'
  | 'agent_response_invalid'
  | 'agent_stream_failed'
  | 'agent_stream_ended';

export class ChatAgentInvocationError extends Error {
  constructor(message: string, readonly reason: ChatAgentInvocationReason, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ChatAgentInvocationError';
  }
}

function httpFailureReason(status: number): ChatAgentInvocationReason {
  return invocationHttpStatuses.includes(status)
    ? `agent_http_${status}` as ChatAgentInvocationReason
    : 'agent_http_other';
}

// Cancellation and the request deadline keep their original error; only real failures are tagged.
function invocationFailure(
  error: unknown,
  signal: AbortSignal,
  message: string,
  reason: ChatAgentInvocationReason,
): unknown {
  if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) return error;
  return new ChatAgentInvocationError(message, reason, { cause: error });
}

function chunkFromEvent(
  event: { event: string; data: string },
  headers: Headers,
): ConversationAgentChunk | undefined {
  if (event.event === 'error') {
    let retryAfterMs: number | undefined;
    let providerCause: unknown;
    const retryAfter = headers.get('retry-after');
    if (retryAfter !== null) {
      const seconds = Number(retryAfter);
      const ms = Number.isFinite(seconds) ? seconds * 1_000 : Date.parse(retryAfter) - Date.now();
      if (Number.isFinite(ms) && ms >= 0) retryAfterMs = ms;
    }
    try {
      const payload = JSON.parse(event.data) as Record<string, unknown>;
      providerCause = payload?.providerCause;
      if (typeof payload?.retry_after === 'number' && Number.isFinite(payload.retry_after) && payload.retry_after >= 0) {
        retryAfterMs = payload.retry_after * 1_000;
      }
    } catch { /* Invalid error metadata is ignored. */ }
    throw new ChatAgentError(errorCode(event.data), retryAfterMs, providerCause);
  }
  if (event.event !== 'delta' && event.event !== 'acknowledgment' && event.event !== 'commentary') return undefined;
  let payload: unknown;
  try {
    payload = JSON.parse(event.data);
  } catch {
    throw new ChatAgentInvocationError('Invalid chat response', 'agent_response_invalid');
  }
  if (typeof payload !== 'object' || payload === null || !('text' in payload) ||
      typeof payload.text !== 'string' || payload.text.length === 0 ||
      (event.event !== 'delta' && Array.from(payload.text).length > 500)) {
    throw new ChatAgentInvocationError('Invalid chat response', 'agent_response_invalid');
  }
  return event.event !== 'delta'
    ? { type: event.event, text: payload.text }
    : payload.text;
}

export function createFoundryInvocationsEndpoint(
  projectEndpoint: string,
  agentName: string,
  agentSessionId?: string,
): URL {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(agentName)) {
    throw new TypeError('Foundry chat agent name is invalid');
  }
  if (agentSessionId !== undefined && !agentSessionIdPattern.test(agentSessionId)) {
    throw new TypeError('Foundry chat session ID is invalid');
  }
  const url = new URL(normalizeFoundryProjectEndpoint(projectEndpoint));
  url.pathname += `/agents/${agentName}/endpoint/protocols/invocations`;
  url.searchParams.set('api-version', 'v1');
  if (agentSessionId !== undefined) url.searchParams.set('agent_session_id', agentSessionId);
  return url;
}

function foundrySessionTelemetry(
  headers: Headers,
  sessionIdUsed: boolean,
  fallbackReason?: `http_${number}`,
): FoundryAgentSessionTelemetry {
  const telemetry: {
    sessionIdUsed: boolean;
    sessionStartType?: 'cold' | 'warm' | 'resume';
    platformMs?: number;
    provisioningMs?: number;
    containerMs?: number;
    agentMs?: number;
    fallbackReason?: `http_${number}`;
  } = { sessionIdUsed, ...(fallbackReason ? { fallbackReason } : {}) };
  const sessionStartType = headers.get('x-ms-debug-latency-session-start-type')?.toLowerCase();
  if (sessionStartType === 'cold' || sessionStartType === 'warm' || sessionStartType === 'resume') {
    telemetry.sessionStartType = sessionStartType;
  }
  const durationHeaders = {
    platformMs: 'x-ms-debug-latency-platform',
    provisioningMs: 'x-ms-debug-latency-provisioning',
    containerMs: 'x-ms-debug-latency-container',
    agentMs: 'x-ms-debug-latency-agent',
  } as const;
  for (const [field, header] of Object.entries(durationHeaders) as
    [keyof typeof durationHeaders, (typeof durationHeaders)[keyof typeof durationHeaders]][]) {
    const value = headers.get(header);
    if (value === null || !/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/u.test(value)) continue;
    const durationMs = Number(value);
    if (Number.isFinite(durationMs) && durationMs <= maxDiagnosticDurationMs) {
      telemetry[field] = durationMs;
    }
  }
  return telemetry;
}

function phaseTimingsFromDone(payload: unknown): AgentPhaseTimings | undefined {
  if (typeof payload !== 'object' || payload === null || !('agentTimings' in payload) ||
      typeof payload.agentTimings !== 'object' || payload.agentTimings === null) return undefined;
  const agentTimings = payload.agentTimings as Record<string, unknown>;
  const timings: AgentPhaseTimings = {};
  for (const phase of [...CHAT_AGENT_PHASES, ...CHAT_AGENT_DIAGNOSTIC_PHASES]) {
    const durationMs = agentTimings[phase];
    if (typeof durationMs === 'number' && Number.isFinite(durationMs) &&
        durationMs >= 0 && durationMs <= maxDiagnosticDurationMs) {
      timings[phase] = durationMs;
    }
  }
  return Object.keys(timings).length > 0 ? timings : undefined;
}

export function createFoundryInvocationConversationAgent(
  projectEndpoint: string,
  agentName: string,
  getToken: (scope: string, signal: AbortSignal) => Promise<string>,
  fetcher: typeof fetch = fetch,
): ConversationAgent {
  createFoundryInvocationsEndpoint(projectEndpoint, agentName);
  return {
    async *stream(input, authorization, signal) {
      const {
        onVisualResult, onAgentPhaseTimings, onAgentSessionTelemetry, onAgentToolCalls,
        agentSessionId, smoke, ...payload
      } = input;
      if (agentSessionId !== undefined && !agentSessionIdPattern.test(agentSessionId)) {
        throw new TypeError('Foundry chat session ID is invalid');
      }
      const connecting = new AbortController();
      const connectionDeadline = setTimeout(() => connecting.abort(
        new DOMException('Chat agent connection timed out', 'TimeoutError'),
      ), connectionTimeoutMs);
      connectionDeadline.unref();
      const requestSignal = AbortSignal.any([signal, connecting.signal]);
      const authStarted = performance.now();
      let token: string;
      try {
        token = await getToken(FOUNDRY_AGENT_SCOPE, requestSignal);
      } catch (error) {
        clearTimeout(connectionDeadline);
        throw invocationFailure(error, requestSignal, 'Foundry authentication unavailable', 'agent_auth_unavailable');
      }
      const authMs = performance.now() - authStarted;
      if (typeof token !== 'string' || !token.trim() || /[\r\n]/u.test(token)) {
        clearTimeout(connectionDeadline);
        throw new ChatAgentInvocationError('Foundry authentication unavailable', 'agent_auth_unavailable');
      }
      const request = (url: URL) => fetcher(url, {
        method: 'POST',
        redirect: 'error',
        headers: {
          Authorization: 'Bearer ' + token,
          Accept: 'text/event-stream',
          'Content-Type': 'application/json',
          'x-ms-debug-latency-enabled': 'true',
        },
        body: JSON.stringify({
          ...payload,
          ...(smoke ? { smoke: true } : { delegatedAuthorization: authorization }),
        }),
        signal: requestSignal,
      });
      const invocationStarted = performance.now();
      const invocationUrl = createFoundryInvocationsEndpoint(projectEndpoint, agentName, agentSessionId);
      let response: Awaited<ReturnType<typeof fetcher>>;
      try {
        response = await request(invocationUrl);
      } catch (error) {
        throw invocationFailure(error, requestSignal, 'Chat agent request failed', 'agent_request_failed');
      } finally {
        clearTimeout(connectionDeadline);
      }
      onAgentSessionTelemetry?.(foundrySessionTelemetry(response.headers, agentSessionId !== undefined));
      if (!response.ok || !response.body ||
          !response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream')) {
        await response.body?.cancel().catch(() => {});
        throw new ChatAgentInvocationError(
          `Chat agent unavailable (HTTP ${response.status})`,
          response.ok ? 'agent_response_invalid' : httpFailureReason(response.status),
        );
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let receivedBytes = 0;
      let completed = false;
      let firstDeltaMs: number | undefined;
      const finish = (event: { event: string; data: string }) => {
        if (event.event !== 'done') return;
        completed = true;
        try {
          const result = JSON.parse(event.data) as Record<string, unknown>;
          const phaseTimings = phaseTimingsFromDone(result);
          if (phaseTimings) {
            // Agent elapsed time excludes hosted dispatch; the residual also includes transport.
            const agentMs = phaseTimings.agent_first_delta;
            delete phaseTimings.agent_auth;
            delete phaseTimings.session_start;
            if (authMs <= maxDiagnosticDurationMs) phaseTimings.agent_auth = authMs;
            if (agentMs !== undefined && firstDeltaMs !== undefined && firstDeltaMs >= agentMs &&
                firstDeltaMs <= maxDiagnosticDurationMs) {
              phaseTimings.session_start = firstDeltaMs - agentMs;
            }
            onAgentPhaseTimings?.(phaseTimings);
          }
          if (Array.isArray(result.smokeToolCalls)) {
            const calls = result.smokeToolCalls.flatMap((item): ConversationAgentToolCall[] => {
              if (typeof item !== 'object' || item === null || !('name' in item) ||
                  typeof item.name !== 'string' || !('outcome' in item) ||
                  (item.outcome !== 'ok' && item.outcome !== 'refused' && item.outcome !== 'error')) return [];
              return [{
                name: item.name,
                ...(typeof item.operation === 'string' ? { operation: item.operation } : {}),
                ...(typeof item.number === 'number' ? { number: item.number } : {}),
                ...(typeof item.page === 'string' ? { page: item.page } : {}),
                outcome: item.outcome,
                ...(typeof item.title === 'string' ? { title: item.title } : {}),
                ...(Array.isArray(item.capabilities) &&
                  item.capabilities.every((value: unknown) => typeof value === 'string')
                  ? { capabilities: item.capabilities } : {}),
                ...(typeof item.refusal === 'string' ? { refusal: item.refusal } : {}),
                ...(typeof item.executed === 'boolean' ? { executed: item.executed } : {}),
              }];
            });
            onAgentToolCalls?.(calls);
          }
          if (result.visualPath === 'image' || result.visualPath === 'caption') {
            onVisualResult?.({ visualPath: result.visualPath,
              ...(typeof result.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9: ._-]{0,127}$/u.test(result.model)
                ? { model: result.model } : {}),
              ...(Number.isSafeInteger(result.inputTokens) && (result.inputTokens as number) >= 0 &&
                (result.inputTokens as number) <= 10_000_000 ? { inputTokens: result.inputTokens as number } : {}),
              ...(Number.isSafeInteger(result.outputTokens) && (result.outputTokens as number) >= 0 &&
                (result.outputTokens as number) <= 10_000_000 ? { outputTokens: result.outputTokens as number } : {}),
              ...(typeof result.description === 'string' && result.description.trim() &&
                Array.from(result.description).length <= 5_000 ? { description: result.description.trim() } : {}),
              ...(typeof result.captionMs === 'number' && Number.isFinite(result.captionMs) &&
                result.captionMs >= 0 && result.captionMs <= maxDiagnosticDurationMs ? { captionMs: result.captionMs } : {}),
              ...(typeof result.visualReason === 'string' && /^[a-z0-9_]{1,64}$/u.test(result.visualReason)
                ? { visualReason: result.visualReason } : {}) });
          }
        } catch { /* Legacy completion has no visual metadata. */ }
      };
      try {
        while (!completed) {
          let chunk: Awaited<ReturnType<typeof reader.read>>;
          try {
            chunk = await reader.read();
          } catch (error) {
            throw invocationFailure(error, requestSignal, 'Chat agent stream failed', 'agent_stream_failed');
          }
          const { done, value } = chunk;
          if (done) break;
          receivedBytes += value.byteLength;
          if (receivedBytes > maxStreamBytes) {
            throw new ChatAgentInvocationError('Chat response exceeded the size limit', 'agent_response_invalid');
          }
          buffer += decoder.decode(value, { stream: true });
          const parsed = parseEvents(buffer);
          for (const event of parsed.events) {
            finish(event);
            if (completed) break;
            const chunk = chunkFromEvent(event, response.headers);
            if (chunk !== undefined) {
              firstDeltaMs ??= performance.now() - invocationStarted;
              yield chunk;
            }
          }
          buffer = parsed.pending;
        }
        if (!completed) {
          buffer += decoder.decode();
          const finalEvents = parseEvents(`${buffer}\n\n`).events;
          for (const event of finalEvents) {
            finish(event);
            if (completed) break;
            const chunk = chunkFromEvent(event, response.headers);
            if (chunk !== undefined) {
              firstDeltaMs ??= performance.now() - invocationStarted;
              yield chunk;
            }
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      if (!completed) throw new ChatAgentInvocationError('Chat agent response ended unexpectedly', 'agent_stream_ended');
    },
  };
}
