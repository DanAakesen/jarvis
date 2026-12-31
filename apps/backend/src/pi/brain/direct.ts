import { FOUNDRY_AGENT_SCOPE } from '../../core/chat-agent.js';
import { readFoundryObject } from '../../core/managed-target-reader.js';
import { inputCache, servedModelName } from '../../core/usage-pricing.js';
import { normalizeFoundryProjectEndpoint } from '../../voice/realtime-protocol.js';
import { PI_MCP_SERVER_LABEL } from '../definition.js';
import { PiGatewayError } from '../errors.js';
import {
  addResponseUsage, httpFailure, pause, readDiagnosticBody,
  type PiBrainRequest, type PiBrainSelection, type PiBrainTransport, type PiEvent,
} from '../gateway.js';
import { turnWhere } from '../mcp.js';
import { ESTIMATED_PROMPT_TOKENS, type PiUsage } from '../pricing.js';
import { rateLimitDetails } from '../rate-limit.js';
import { openPiDoor, type PiDoorFactory, type PiDoorSession, type PiDoorTool } from './door.js';
import { isBrainFailureDetail } from './outcomes.js';

/**
 * The background route's model call: direct Foundry Responses on PI's own deployment, with no agent, no conversation and no
 * Chat model. The Jarvis tools are reached through the same door the managed agent uses, so every check there still applies.
 */

const maxResponsesPerWake = 24;
const maxToolCallsPerWake = 48;
const maxOutputTokens = 16_000;
// A request refused with 429 generated and billed nothing, so the same one may be sent again.
const maxRateRetries = 2;
// Used when the provider names no wait: both retries together then cross its one-minute token window.
const rateBackoffMs = 20_000;
// What a resent request needs before the wake deadline; one cut off there is still charged.
const retryHeadroomMs = 30_000;
const inlineSkill = 'jarvis-brain';
const loadSkill = 'load_skill';
const notSentCodes = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);

/** False for a connection that failed before the request left, which cannot have been billed. */
export function mayHaveBeenSent(error: unknown): boolean {
  const cause = isRecord(error) || error instanceof Error ? (error as { cause?: unknown }).cause : undefined;
  const code = isRecord(cause) || cause instanceof Error ? (cause as { code?: unknown }).code : undefined;
  return !(typeof code === 'string' && notSentCodes.has(code));
}

export interface PiBrainSkill {
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
}

export interface PiBrainInstructions {
  readonly instructions: string;
  /** `jarvis-brain` is sent with every wake; the model loads any other skill by name. */
  readonly skills?: readonly PiBrainSkill[];
}

export interface DirectBrainOptions {
  readonly projectEndpoint: string;
  readonly getToken: (scope: string, signal: AbortSignal) => Promise<string>;
  /** PI's own deployment and reasoning effort. Without one no wake runs; Chat's selection is never borrowed. */
  readonly selection: () => PiBrainSelection | undefined;
  readonly instructions: (signal: AbortSignal) => Promise<PiBrainInstructions>;
  readonly door: () => PiDoorFactory | undefined;
  readonly fetcher?: typeof fetch;
  readonly requestTimeoutMs?: number;
}

interface FunctionCall {
  readonly call_id: string;
  readonly name: string;
  readonly arguments: string;
}

type Posted = { readonly reply: Record<string, unknown>; readonly usage: PiUsage; readonly reduced: boolean }
  | { readonly error: unknown; readonly usage?: PiUsage | undefined; readonly rateLimit?: ReturnType<typeof rateLimitDetails> };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const tokens = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 100_000_000 ? value : undefined;

export function responseUsage(value: unknown): PiUsage | undefined {
  if (!isRecord(value) || typeof value.input_tokens !== 'number') return undefined;
  const inputTokens = tokens(value.input_tokens);
  const outputTokens = tokens(value.output_tokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const { cache } = inputCache(value.input_tokens_details, inputTokens);
  return { inputTokens, outputTokens, ...(cache ?? { cachedTokens: 0, cacheUnknown: true }) };
}

// Unknown usage is never zero: the whole request is charged at full input price.
const estimatedUsage = (requestCharacters: number, outputLimit: number, replyCharacters = 0): PiUsage => ({
  inputTokens: Math.max(ESTIMATED_PROMPT_TOKENS, Math.ceil(requestCharacters / 3)), cachedTokens: 0,
  // Encrypted reasoning and JSON framing can be much larger than the generated tokens.
  outputTokens: Math.min(outputLimit, Math.ceil(replyCharacters / 3)), estimatedInput: true,
});

function composedInstructions({ instructions, skills = [] }: PiBrainInstructions): string {
  const inline = skills.find((skill) => skill.name === inlineSkill);
  const others = skills.filter((skill) => skill.name !== inlineSkill);
  return [
    instructions,
    inline ? `## Skill: ${inline.name}\n\n${inline.instructions}` : '',
    others.length
      ? `## Other skills\n\nRead one with ${loadSkill} before following it.\n\n${others.map((skill) => `- ${skill.name}: ${skill.description}`).join('\n')}`
      : '',
  ].filter(Boolean).join('\n\n');
}

// The backend sets the turn itself, so the model is never asked for it.
const withoutTurn = (schema: Readonly<Record<string, unknown>>) => ({
  ...Object.fromEntries(Object.entries(schema).filter(([key]) => key !== '$schema')),
  properties: Object.fromEntries(Object.entries(isRecord(schema.properties) ? schema.properties : {}).filter(([key]) => key !== 'turn')),
  ...(Array.isArray(schema.required) ? { required: schema.required.filter((name) => name !== 'turn') } : {}),
});

function functionTools(tools: readonly PiDoorTool[], skills: readonly string[]) {
  return [
    ...tools.map((tool) => ({
      type: 'function', name: tool.name, description: tool.description.replace(` ${turnWhere}`, ''),
      parameters: withoutTurn(tool.inputSchema), strict: false,
    })),
    ...(skills.length ? [{
      type: 'function', name: loadSkill, description: 'Read the full instructions of one listed skill.',
      parameters: {
        type: 'object', properties: { name: { type: 'string', enum: skills } }, required: ['name'], additionalProperties: false,
      },
      strict: false,
    }] : []),
  ];
}

/**
 * Every request replays every earlier result, and searches overlap. A full definition identical to the one this wake already
 * holds for that name keeps only the name. Anything else, and any reply not in the expected shape, is replayed as it came.
 */
export function slimDiscovery(text: string, held: Map<string, string>): string {
  let reply: unknown;
  try { reply = JSON.parse(text); } catch { return text; }
  if (!isRecord(reply) || reply.tool !== 'find_tools' || reply.outcome !== 'ok' || !isRecord(reply.result) ||
    reply.result.truncated === true || !Array.isArray(reply.result.tools) || JSON.stringify(reply) !== text) return text;
  let repeated = false;
  const tools = reply.result.tools.map((tool: unknown) => {
    if (!isRecord(tool) || typeof tool.name !== 'string' || !isRecord(tool.parameters)) return tool;
    const definition = JSON.stringify(tool);
    if (held.get(tool.name) !== definition) {
      held.set(tool.name, definition);
      return tool;
    }
    repeated = true;
    return { name: tool.name, definitionAbove: true };
  });
  return repeated ? JSON.stringify({ ...reply, result: { ...reply.result, tools } }) : text;
}

const parts = (item: unknown): readonly Record<string, unknown>[] =>
  isRecord(item) && item.type === 'message' && Array.isArray(item.content) ? item.content.filter(isRecord) : [];

export const refused = (output: readonly unknown[]) => output.some((item) => parts(item).some((part) => part.type === 'refusal'));

/**
 * Whether the answer came from the model PI's deployment is mapped to. Azure may name the requested deployment or the
 * model it serves, which usually carries its version date. Without a mapping or a reported name, nothing is compatible.
 */
export function servedSelectedModel(selection: PiBrainSelection, served: unknown): boolean {
  const underlying = selection.underlyingModel?.trim().toLowerCase();
  if (!underlying || typeof served !== 'string') return false;
  const name = served.trim().toLowerCase();
  return name === selection.model.trim().toLowerCase() || name === underlying ||
    name.replace(/-\d{4}-\d{2}-\d{2}$/u, '') === underlying;
}

export const finalText = (output: readonly unknown[]) => output
  .filter((item) => !(isRecord(item) && item.phase === 'commentary'))
  .flatMap((item) => parts(item).flatMap((part) => part.type === 'output_text' && typeof part.text === 'string' ? [part.text] : []))
  .join('')
  .trim();

function unfinished(reply: Record<string, unknown>, reduced: boolean): PiGatewayError {
  const code = isRecord(reply.error) ? reply.error.code : undefined;
  const reason = isRecord(reply.incomplete_details) ? reply.incomplete_details.reason : undefined;
  if (reduced && reply.status === 'incomplete' && reason === 'max_output_tokens') {
    return new PiGatewayError('pi_failed', 'cut_off', { detail: 'reduced_response_truncated' });
  }
  const detail = reply.status === 'failed'
    ? typeof code === 'string' && code !== 'reduced_response_truncated' && isBrainFailureDetail(code) ? code : 'other'
    : reason === 'max_output_tokens' || reason === 'content_filter' ? reason : 'incomplete_response';
  return new PiGatewayError('pi_failed', 'cut_off', { detail });
}

export function createDirectBrain(options: DirectBrainOptions): PiBrainTransport {
  const url = `${normalizeFoundryProjectEndpoint(options.projectEndpoint).replace(/\/+$/u, '')}/openai/v1/responses`;
  const fetcher = options.fetcher ?? fetch;
  const requestTimeoutMs = options.requestTimeoutMs ?? 120_000;

  /** One request. Include an estimate for a failed one the service may still have processed. */
  async function post(encode: (limit: number) => string, request: PiBrainRequest, total: PiUsage | undefined, onHeaders: () => void): Promise<Posted> {
    const { signal, authorizeContinuation, holdsLease } = request;
    let token: string;
    try { token = await options.getToken(FOUNDRY_AGENT_SCOPE, signal); }
    catch (error) {
      return {
        error: signal.aborted ? error : new PiGatewayError('pi_unavailable', 'sign_in_failed', { cause: error, detail: 'token_unavailable' }),
      };
    }
    signal.throwIfAborted();
    let limit = maxOutputTokens;
    let body = encode(limit);
    if (authorizeContinuation) {
      // The exact payload includes the instructions, every tool, previous calls,
      // encrypted reasoning and tool outputs. Bound framing and the failure estimate too.
      const inputTokens = Math.max(ESTIMATED_PROMPT_TOKENS, Buffer.byteLength(body, 'utf8') + 256);
      const observed = total ?? { inputTokens: 0, cachedTokens: 0, outputTokens: 0 };
      const grant = await authorizeContinuation({ ...observed }, { inputTokens, outputTokens: limit });
      if (grant !== true) {
        if (!grant || !Number.isSafeInteger(grant.outputTokens) || grant.outputTokens < 1 || grant.outputTokens >= limit) {
          throw new PiGatewayError('pi_budget_exhausted', 'allowance_used', { detail: 'background_budget_reservation' });
        }
        limit = grant.outputTokens;
        body = encode(limit);
        if (Buffer.byteLength(body, 'utf8') + 256 > inputTokens) {
          throw new PiGatewayError('pi_budget_exhausted', 'allowance_used', { detail: 'background_budget_reservation' });
        }
      }
    }
    signal.throwIfAborted();
    if (holdsLease && !await holdsLease()) throw new Error('PI dispatch no longer owned');
    signal.throwIfAborted();
    const timeout = AbortSignal.timeout(requestTimeoutMs);
    const both = AbortSignal.any([signal, timeout]);
    const estimate = estimatedUsage(body.length, limit);
    let response: Response;
    try {
      response = await fetcher(url, {
        method: 'POST', redirect: 'error', body, signal: both,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
      });
    } catch (error) {
      if (signal.aborted) return { error, usage: estimate };
      if (timeout.aborted) {
        return { error: new PiGatewayError('pi_timeout', 'no_answer_in_time', { cause: error, detail: 'connect_timeout' }), usage: estimate };
      }
      return {
        error: new PiGatewayError('pi_unavailable', 'unreachable', { cause: error, detail: 'connect_failed' }),
        usage: mayHaveBeenSent(error) ? estimate : undefined,
      };
    }
    onHeaders();
    if (response.status === 429) {
      const diagnostic = await readDiagnosticBody(response, both);
      return { error: httpFailure(429), rateLimit: rateLimitDetails(diagnostic?.error ?? diagnostic, new Date(), response.headers) };
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return { error: httpFailure(response.status), usage: response.status === 408 || response.status >= 500 ? estimate : undefined };
    }
    try {
      const reply = await readFoundryObject(response, both);
      return { reply, reduced: limit < maxOutputTokens, usage: responseUsage(reply.usage) ??
        estimatedUsage(body.length, limit, JSON.stringify(Array.isArray(reply.output) ? reply.output : []).length) };
    } catch (error) {
      if (signal.aborted) return { error, usage: estimate };
      return {
        error: timeout.aborted
          ? new PiGatewayError('pi_timeout', 'took_too_long', { cause: error, detail: 'connect_timeout' })
          : new PiGatewayError('pi_failed', 'cut_off', { cause: error, detail: 'malformed_response' }),
        usage: estimate,
      };
    }
  }

  async function answer(door: PiDoorSession, skills: readonly PiBrainSkill[], turn: string, call: FunctionCall, signal: AbortSignal) {
    let args: unknown;
    try { args = JSON.parse(call.arguments); } catch { args = undefined; }
    if (!isRecord(args)) return { text: 'The arguments were not a JSON object, so nothing was done.', isError: true };
    if (call.name === loadSkill) {
      const skill = skills.find((candidate) => candidate.name === args.name);
      return skill ? { text: skill.instructions, isError: false } : { text: 'No such skill.', isError: true };
    }
    if (!door.tools.some((tool) => tool.name === call.name)) return { text: 'Unknown tool. Nothing was done.', isError: true };
    // The turn is the wake's own: a value the model wrote is never used.
    return door.call(call.name, { ...args, turn }, call.call_id).catch(() => {
      signal.throwIfAborted();
      return { text: 'The tool request failed. Its outcome is unknown.', isError: true };
    });
  }

  async function* respond(request: PiBrainRequest): AsyncGenerator<PiEvent> {
    const { signal, selection, onStage } = request;
    const factory = options.door();
    if (!factory) throw new PiGatewayError('pi_unavailable', 'unreachable', { detail: 'direct_transport_not_configured' });
    const source = await options.instructions(signal).catch((error: unknown) => {
      signal.throwIfAborted();
      throw new PiGatewayError('pi_unavailable', 'unreachable', { cause: error, detail: 'instructions_unavailable' });
    });
    if (!source.instructions.trim()) {
      throw new PiGatewayError('pi_unavailable', 'unreachable', { detail: 'instructions_unavailable' });
    }
    const door = await openPiDoor(factory, signal);
    try {
      const skills = source.skills ?? [];
      const loadable = skills.filter((skill) => skill.name !== inlineSkill);
      const instructions = composedInstructions(source);
      const tools = functionTools(door.tools, loadable.map((skill) => skill.name));
      const input: unknown[] = [{ role: 'user', content: [{ type: 'input_text', text: request.message }] }];
      const definitions = new Map<string, string>();
      let total: PiUsage | undefined;
      let called = 0;
      let answered = 0;
      for (let round = 1; ; round += 1) {
        signal.throwIfAborted();
        const encode = (limit: number) => JSON.stringify({
          model: selection.model, instructions, input, tools, store: false, include: ['reasoning.encrypted_content'],
          reasoning: { effort: selection.effort }, max_output_tokens: limit,
        });
        let posted: Posted;
        for (let attempt = 1; ; attempt += 1) {
          onStage?.('response_headers', round);
          posted = await post(encode, request, total, () => onStage?.('response_body', round));
          if ('reply' in posted || !posted.rateLimit) break;
          signal.throwIfAborted();
          // Tools already run stay in `input` and are never run again. Each attempt passes the budget and lease again.
          const { retryAfterMs } = posted.rateLimit;
          // The provider's wait, never under a second per attempt. Without one, a growing wait with jitter.
          const delayMs = retryAfterMs === undefined
            ? Math.round(rateBackoffMs * attempt * (1 + Math.random() / 4))
            : Math.max(retryAfterMs, 1_000 * attempt);
          const retry = attempt <= maxRateRetries && delayMs + retryHeadroomMs <= request.deadlineAt - performance.now();
          yield { kind: 'rate_limited', round, attempt, delayMs, retry, ...posted.rateLimit };
          if (!retry) break;
          onStage?.('retry_wait', round);
          await pause(delayMs, signal);
        }
        if (!('reply' in posted)) {
          if (posted.usage) yield { kind: 'round_done', usage: posted.usage };
          throw posted.error;
        }
        const { reply, usage } = posted;
        const output: readonly unknown[] = Array.isArray(reply.output) ? reply.output : [];
        total = addResponseUsage(total, usage);
        const served = servedSelectedModel(selection, reply.model);
        // Another model's tokens are never counted as PI's. Only an unfinished reply may leave its model out.
        const other = !served && (typeof reply.model === 'string' || reply.status === 'completed')
          ? { otherModel: servedModelName(reply.model, selection.model) } : {};
        if (reply.status !== 'completed') {
          yield { kind: 'round_done', usage, ...other };
          throw unfinished(reply, posted.reduced);
        }
        // Before any call is announced or run: an answer from another model, or one that refuses, changes nothing.
        const rejected = !served ? 'served_model_mismatch' : refused(output) ? 'refused' : undefined;
        if (rejected) {
          yield { kind: 'round_done', usage, ...other, ...(typeof reply.model === 'string' ? { servedModel: reply.model } : {}) };
          throw new PiGatewayError('pi_failed', 'cut_off', { detail: rejected });
        }
        const calls = output.filter((item): item is Record<string, unknown> => isRecord(item) && item.type === 'function_call');
        if (calls.length === 0) {
          const text = finalText(output);
          if (!text) {
            yield { kind: 'round_done', usage };
            throw new PiGatewayError('pi_failed', 'cut_off', { detail: 'empty_response' });
          }
          onStage?.('stream', round);
          yield { kind: 'delta', text };
          // Price this request with its own evidence. The final done remains the token total.
          yield { kind: 'round_done', usage };
          yield {
            kind: 'done', usage: total, responseId: typeof reply.id === 'string' ? reply.id : null, rounds: round, answered,
            ...(typeof reply.model === 'string' ? { servedModel: reply.model } : {}),
          };
          return;
        }
        const owned = calls.flatMap((item): FunctionCall[] =>
          typeof item.call_id === 'string' && typeof item.name === 'string' && typeof item.arguments === 'string'
            ? [{ call_id: item.call_id, name: item.name, arguments: item.arguments }]
            : []);
        const limit = owned.length !== calls.length ? 'client_call_without_id'
          : round >= maxResponsesPerWake ? 'client_tool_round_limit'
            : called + owned.length > maxToolCallsPerWake ? 'too_many_client_calls' : undefined;
        if (limit) {
          yield { kind: 'round_done', usage };
          throw new PiGatewayError('pi_failed', 'cut_off', { detail: limit });
        }
        called += owned.length;
        // Calls are announced before their response is counted, so a later failure is not estimated twice.
        for (const call of owned) yield { kind: 'tool', server: PI_MCP_SERVER_LABEL, id: call.call_id };
        yield { kind: 'round_done', usage };
        onStage?.('client_calls', round);
        await request.progress?.prepare(owned);
        input.push(...output);
        for (const call of owned) {
          signal.throwIfAborted();
          const result = await answer(door, loadable, request.turn, call, signal);
          const output = call.name === 'find_tools' && !result.isError ? slimDiscovery(result.text, definitions) : result.text;
          input.push({ type: 'function_call_output', call_id: call.call_id, output });
          answered += 1;
          yield { kind: 'tool_done', server: PI_MCP_SERVER_LABEL, name: call.name, failed: result.isError, id: call.call_id };
        }
        onStage?.('continuation', round);
        yield { kind: 'round_start', round: round + 1, answered };
      }
    } finally {
      await door.close().catch(() => undefined);
    }
  }

  return { selection: options.selection, respond };
}
