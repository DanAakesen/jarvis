import type { FastifyInstance, FastifyRequest } from 'fastify';
import { isBrainOnlyTool, isInteractiveOnlyTool } from '../pi/brain/policy.js';
import { gmailAccessGuard } from './gmail-access-policy.js';
import { readOnlyTools, writingTools } from './tool-effects.js';
import type { ToolReceipt } from './tool-receipt.js';

// Kept as HTTP compatibility endpoints for older clients, but no longer
// advertised to the assistant as part of normal owner-request execution.
const legacyConfirmationTools = new Set([
  'get_pending_issue', 'confirm_create_issue', 'confirm_project_archive',
]);
// Dan answers a pending calendar or draft delete in Chat or Voice; a background wake never does.
const replyConfirmationTools = new Set(['calendar_get_pending_change', 'calendar_confirm_change', 'mail_confirm_action']);
const situationActivationTools = new Set(['situation_read', 'situation_lookup', 'situation_commit', 'situation_patch']);
export function isSituationActivationTool(name: string): boolean {
  return situationActivationTools.has(name);
}
export function isCurrentAssistantTool(name: string): boolean {
  // The brain's own tools exist for background wakes only; chat and voice never see them.
  return !legacyConfirmationTools.has(name) && !isBrainOnlyTool(name) && !isSituationActivationTool(name);
}

/** A fresh precise iPhone location is requested during an interactive turn. Wakes use passive observations. */
export function isWakeTool(name: string): boolean {
  return !legacyConfirmationTools.has(name) && !replyConfirmationTools.has(name) &&
    name !== 'get_current_location' && !isInteractiveOnlyTool(name);
}

export interface JarvisTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  /** Non-authorizing execution semantics shared with chat and voice capability adapters. */
  readonly execution?: ToolExecutionMetadata;
  /** Persist only outcome metadata for tools whose arguments or results contain private data. */
  readonly sensitive?: boolean;
  /**
   * The tool's only effect is showing Dan a visual (it is still classified as an action). A turn whose receipts are all
   * successful presentations of a visual Dan can see needs no words; any other action still does. A function names the
   * arguments that only present, and counts in typed Chat only.
   */
  readonly presentationOnly?: true | ((input: Record<string, unknown>) => boolean);
  /** The visual holds the model's own content, so in typed Chat a later call that shows one replaces a refused attempt. */
  readonly composesVisual?: true;
  /**
   * The same call may safely run again for work a wake already tried: it recognises what it wrote and only completes what is
   * missing. Every other action tool is refused when an earlier attempt at the same work already ran it with the same arguments.
   */
  readonly wakeRepeatable?: true;
  /** The reflex may execute this tool directly after a high-confidence, no-confirmation decision. */
  readonly reflexSafe?: boolean;
  /** Phone sessions may execute this tool without a P7-03 Teams approval. */
  readonly publicAllowedOnPhone?: boolean;
  /** Refuse phone calls before approval, even when the tool is otherwise public. */
  readonly denyOnPhone?: boolean;
  readonly bodyLimit?: number;
  /**
   * Names the concrete problem when the arguments fail schema validation, so a refusal tells the model what to
   * fix. The text must be value-free (static wording, enumerations, counts and known property names only):
   * it reaches the model and the logs. Return undefined when nothing concrete can be said.
   */
  readonly explainInvalidInput?: (input: unknown, app: FastifyInstance) => string | undefined;
  /** Validates raw tool JSON before Fastify's AJV type coercion. */
  readonly validateInput?: (input: unknown) => boolean;
  /** How a result of this tool becomes a receipt for an autonomous change. Without it the tool never produces an "I did X" claim. */
  readonly receipt?: ToolReceipt;
  /**
   * What Dan is told from a successful read when the model never wrote its answer: plain words made from the recorded result alone,
   * in the language of his words this turn (`da` or `en`; English when unknown). It is kept in memory for that one turn, never sent
   * to the model, logged or stored, and is used only for a read. Return undefined when the result cannot be trusted as an answer;
   * it must not throw.
   */
  readonly readout?: (result: unknown, input: unknown, language?: 'da' | 'en') => string | undefined;
  /**
   * A sentence with a link that makes the readout actionable, such as the Apple Maps link of a server lookup. Chat shows it after the
   * readout and Voice never speaks it, because a link read aloud is noise. Return undefined when the result has no link of its own.
   * It must not throw.
   */
  readonly readoutLink?: (result: unknown, input: unknown, language?: 'da' | 'en') => string | undefined;
  /**
   * True when the readout lists what a search matched, not what a match says, such as the subjects of a mail search. It is still told
   * when no reply was written, but never as the complete answer, because a list of matches does not show that any of them was read.
   */
  readonly searchEvidence?: (result: unknown, input: unknown) => boolean;
  /** A useful part of this read belongs beside other answers, but cannot settle the whole request. */
  readonly partialReadout?: boolean;
  /**
   * Why a background wake may not make this call with these arguments, or undefined when it may. PI's tool door checks it before the
   * call runs or is stubbed, so a rehearsal refuses what a real wake would; the tool checks it again itself.
   */
  readonly wakeRefusal?: (input: Record<string, unknown>) => string | undefined;
  /** The core dispatcher supplies validated input, the request and a cancellation signal. */
  readonly execute: (input: unknown, request: FastifyRequest, signal: AbortSignal) => Promise<unknown>;
}

export type ToolEffect = 'read' | 'action' | 'unclassified';

export interface ToolExecutionMetadata {
  readonly defaultEffect: ToolEffect;
  readonly operation?: {
    readonly field: string;
    readonly effects: Readonly<Record<string, Exclude<ToolEffect, 'unclassified'>>>;
  };
}

/**
 * What one call of a tool does. An operation can be named by a string or a boolean flag. An unmatched operation is
 * `unclassified` unless the declaration sets an explicit `*` effect; a tool without operations uses its default effect.
 */
export function effectOf(tool: Pick<JarvisTool, 'execution'>, input: unknown): ToolEffect {
  const execution = tool.execution;
  if (!execution) return 'unclassified';
  const { operation } = execution;
  if (!operation) return execution.defaultEffect;
  const named = input !== null && typeof input === 'object' ? (input as Record<string, unknown>)[operation.field] : undefined;
  const key = typeof named === 'boolean' ? String(named) : named;
  return typeof key === 'string' && Object.hasOwn(operation.effects, key)
    ? operation.effects[key]! : operation.effects['*'] ?? 'unclassified';
}

/** Like `effectOf`, but also resolves tools listed in `readOnlyTools` (which carry no `execution` metadata) to `'read'`. */
export function declaredEffectOf(tool: Pick<JarvisTool, 'name' | 'execution'>, input: unknown): ToolEffect {
  const effect = effectOf(tool, input);
  return effect === 'unclassified' && tool.execution === undefined && readOnlyTools.has(tool.name) ? 'read' : effect;
}

/**
 * Thrown by a tool that deliberately declines an action. The reason is shown to
 * Dan, so it must be safe to expose; any other thrown error is reported as a failure.
 */
export class ToolRefusal extends Error {
  constructor(reason: string) {
    const trimmed = typeof reason === 'string' ? reason.trim() : '';
    if (!trimmed || trimmed.length > 500) throw new TypeError('Invalid tool refusal reason');
    super(trimmed);
    this.name = 'ToolRefusal';
  }
}

/** A sanitized failure detail that is safe to show the user without provider internals. */
export class ToolFailure extends Error {
  /**
   * True when the text itself says what is and is not known: the call may or may not have done its work, or only part of it did
   * ("created, but the handoff could not be confirmed"). It is then shown as written, without "Not done." in front, and a repeat
   * of the call is not blindly run again. False means the tool claims nothing happened.
   */
  readonly outcomeUnknown: boolean;

  constructor(reason: string, options: { readonly outcomeUnknown?: true } = {}) {
    const trimmed = typeof reason === 'string' ? reason.trim() : '';
    if (!trimmed || trimmed.length > 500) throw new TypeError('Invalid tool failure reason');
    super(trimmed);
    this.name = 'ToolFailure';
    this.outcomeUnknown = options.outcomeUnknown === true;
  }
}

/** Whether a command frame reached a client before a refusal or failure; carried by typed errors, never inferred from text. */
export type DispatchState = 'not_sent' | 'sent_refused' | 'uncertain';

const DISPATCH_STATES: ReadonlySet<string> = new Set<DispatchState>(['not_sent', 'sent_refused', 'uncertain']);

/**
 * The delivery state a typed refusal or failure carries, as fields for the tool result so a caller can tell a command that
 * never left the backend from one a client declined or left unacknowledged. An untyped error has none.
 */
export function dispatchFieldsOf(error: unknown): {
  readonly dispatched: boolean;
  readonly dispatchState: DispatchState;
  readonly dispatchReason?: string;
} | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const { dispatchState, dispatchReason } = error as { dispatchState?: unknown; dispatchReason?: unknown };
  if (typeof dispatchState !== 'string' || !DISPATCH_STATES.has(dispatchState)) return undefined;
  return {
    dispatched: dispatchState !== 'not_sent',
    dispatchState: dispatchState as DispatchState,
    ...(typeof dispatchReason === 'string' && /^[a-z_]{1,40}$/u.test(dispatchReason) ? { dispatchReason } : {}),
  };
}

export interface RegisteredTool extends JarvisTool {
  readonly moduleId: string;
}

/** Read-only after composition; this catalogue does not expose an HTTP dispatcher. */
export interface ToolRegistry {
  list(): readonly RegisteredTool[];
  get(name: string): RegisteredTool | undefined;
}

function freezeSchema(value: unknown): void {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freezeSchema(child);
    Object.freeze(value);
  }
}

function validExecutionMetadata(value: unknown): value is ToolExecutionMetadata {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const metadata = value as Record<string, unknown>;
  if (Object.keys(metadata).some((key) => !['defaultEffect', 'operation'].includes(key))) return false;
  if (!['read', 'action', 'unclassified'].includes(String(metadata.defaultEffect))) return false;
  if (metadata.operation === undefined) return true;
  if (!metadata.operation || typeof metadata.operation !== 'object' || Array.isArray(metadata.operation)) {
    return false;
  }
  const operation = metadata.operation as Record<string, unknown>;
  if (Object.keys(operation).some((key) => !['field', 'effects'].includes(key))) return false;
  if (typeof operation.field !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(operation.field) ||
      !operation.effects || typeof operation.effects !== 'object' || Array.isArray(operation.effects)) return false;
  const effects = Object.entries(operation.effects);
  return effects.length > 0 && effects.every(([name, effect]) =>
    (name === '*' || /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u.test(name)) && (effect === 'read' || effect === 'action'));
}

/** agents/jarvis/limits.json is the single source; a test fails if these limits drift from it. */
export const MAX_TOOL_DESCRIPTION_CHARACTERS = 4_000;
export const MAX_CATALOGUE_BYTES = 1024 * 1024;

export function createToolRegistry(modules: readonly { id: string; tools: readonly JarvisTool[] }[]): ToolRegistry {
  const tools = new Map<string, RegisteredTool>();
  const guardGmailAccess = gmailAccessGuard();
  for (const module of modules) {
    for (const tool of module.tools) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(tool.name) || !tool.description.trim() || tools.has(tool.name)) {
        throw new Error('Invalid or duplicate Jarvis tool');
      }
      if (tool.inputSchema.type !== 'object' || typeof tool.execute !== 'function') {
        throw new Error('Invalid Jarvis tool contract');
      }
      if (tool.execution !== undefined && !validExecutionMetadata(tool.execution)) {
        throw new Error('Invalid Jarvis tool execution metadata');
      }
      if (tool.description.length > MAX_TOOL_DESCRIPTION_CHARACTERS) {
        throw new Error(`Jarvis tool ${tool.name} description exceeds ${MAX_TOOL_DESCRIPTION_CHARACTERS} characters`);
      }
      const inputSchema = structuredClone(tool.inputSchema);
      freezeSchema(inputSchema);
      const declared = tool.execution ?? (Object.hasOwn(writingTools, tool.name) ? writingTools[tool.name] : undefined);
      const execution = declared === undefined ? undefined : structuredClone(declared);
      if (execution) freezeSchema(execution);
      tools.set(tool.name, Object.freeze({
        ...tool, execute: guardGmailAccess(tool), inputSchema, ...(execution ? { execution } : {}),
        moduleId: module.id,
      }));
    }
  }
  const catalogueBytes = Buffer.byteLength(JSON.stringify([...tools.values()].map(({ name, description, inputSchema, execution }) => ({
    name, description, inputSchema, ...(execution ? { execution } : {}),
  }))));
  if (catalogueBytes > MAX_CATALOGUE_BYTES) {
    throw new Error(`Jarvis tool catalogue is ${catalogueBytes} bytes; the agent accepts at most ${MAX_CATALOGUE_BYTES}.`);
  }
  const catalogue = Object.freeze([...tools.values()]);
  return Object.freeze({ list: () => catalogue, get: (name: string) => tools.get(name) });
}
