import {
  isVoiceLiveReasoningEffort,
  isVoiceLiveVerbosity,
  isVoiceLiveVoice,
  type VoiceLiveReasoningEffort,
  type VoiceLiveVerbosity,
} from '@jarvis/contracts';
import { GPT_REALTIME_DEPLOYMENT } from './realtime-protocol.js';

/*
 * TRIAL ONLY: the `session` body for one owner-initiated GPT-Live 1.2 test. Only `live-entry-trial.ts` imports this module in
 * production, with the two deployment names of `config.liveTrial` (`JARVIS_LIVE_TRIAL_DEPLOYMENT` and
 * `JARVIS_LIVE_TRIAL_BACKEND_DEPLOYMENT`), and it is mounted only when both are set. The production Realtime deployment
 * (`GPT_REALTIME_DEPLOYMENT`) stays the Voice default, and `core/model-catalog.ts` still refuses a Live deployment as the Voice role.
 *
 * It writes no model instruction and chooses no deployment. The host injects the Live instructions, the backend Responses
 * deployment, its instructions and its tools, and this module only checks them and lays them out as the documented body. The one
 * thing it pins is the identity the owner verified (`LIVE_TRIAL_IDENTITY`), as a label for tests and reports: the wire carries a
 * deployment NAME, which the deployment owner chooses and nothing here guesses.
 *
 * ASSUMED, from Microsoft Learn (2026-12-16 to 12-18) unless marked, and decided only by a real session:
 *  C1 `session` is a strict config object: `model`, `instructions`, `audio.output.voice` and `delegation` only. An unknown field
 *     (for example a Jarvis `origin`) is rejected by the service, so this body has none. `audio.output.voice` (default `marin`),
 *     `delegation.responses.reasoning.effort` and `delegation.responses.text.verbosity` are sent only when Dan chose them.
 *  C2 `session.model` is the deployment NAME (it may differ from the model id), required and immutable. That the account offers
 *     model `gpt-live-1.2` version `2026-12-18` in Sweden Central was verified by the owner from the account, not from Learn.
 *  C3 A client-actionable function call reaches Jarvis only through a Responses delegation; a `client` delegation carries no tool
 *     call (live-delegation.ts), so this body always asks for `responses` and the tools are the backend's. They are only in
 *     `delegation.responses.tools`, never on the Live model itself (C1 gives `session` no tool field), so only the backend model
 *     Live delegates to can call them. That Live delegates with no spoken request, or perceives the shared video, is documented nowhere.
 *  C4 `delegation.responses.model` names a Responses-capable deployment. Whether it must live on the same resource, and what it
 *     costs per call, is unverified and is the owner's decision.
 *  C5 A hosted tool such as `web_search` runs on the service with normal Responses charges, outside the Voice tool execution
 *     boundary. This module refuses it. That is a proposal for the owner to confirm.
 * Parallel tool calls stay on: the adapter, not this body, refuses an unsafe mixed batch (tool-policy.ts).
 */

/** What the owner verified in the account. A label for reports and tests: nothing sends it, and the wire carries the deployment name. */
export const LIVE_TRIAL_IDENTITY = Object.freeze({ model: 'gpt-live-1.2', version: '2026-12-18', region: 'swedencentral' } as const);

export interface LiveTrialFunctionTool {
  readonly type: 'function';
  readonly name: string;
  readonly description?: string;
  readonly parameters?: Readonly<Record<string, unknown>>;
}

export interface LiveTrialConfigInput {
  /** `session.model`: the name of the Live deployment, as the deployment owner created it. */
  readonly liveDeployment: string;
  /** `session.instructions`, written by the host. */
  readonly instructions: string;
  /** `session.audio.output.voice`; absent leaves the service default. */
  readonly voice?: string;
  /** The Responses delegation: the model that answers tool turns, with its own instructions and the function tools Jarvis executes. */
  readonly backend: {
    readonly deployment: string;
    readonly instructions: string;
    readonly tools: readonly LiveTrialFunctionTool[];
    readonly reasoningEffort?: VoiceLiveReasoningEffort;
    readonly verbosity?: VoiceLiveVerbosity;
  };
}

const DEPLOYMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const TOOL_KEYS: ReadonlySet<string> = new Set(['type', 'name', 'description', 'parameters']);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Throws a code that names the field and never echoes its value (instructions are host-authored and may be long or sensitive). */
function fail(code: string): never {
  throw new Error(`live_trial_${code}`);
}

function deploymentName(value: unknown, field: string): string {
  if (typeof value !== 'string' || !DEPLOYMENT_PATTERN.test(value)) fail(`${field}_invalid`);
  if (value === GPT_REALTIME_DEPLOYMENT) fail(`${field}_is_production_realtime`);
  return value;
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) fail(`${field}_invalid`);
  return value;
}

function chosen<T extends string>(value: unknown, accepts: (value: unknown) => value is T, field: string): T {
  if (!accepts(value)) fail(`${field}_invalid`);
  return value;
}

function functionTools(value: unknown): LiveTrialFunctionTool[] {
  if (!Array.isArray(value)) fail('tools_invalid');
  const names = new Set<string>();
  return (value as unknown[]).map(tool => {
    if (!isRecord(tool)) fail('tool_invalid');
    if (tool.type !== 'function') fail('tool_not_function');
    if (Object.keys(tool).some(key => !TOOL_KEYS.has(key))) fail('tool_field_unknown');
    if (typeof tool.name !== 'string' || !TOOL_NAME_PATTERN.test(tool.name)) fail('tool_name_invalid');
    if (names.has(tool.name)) fail('tool_name_duplicate');
    names.add(tool.name);
    if (tool.description !== undefined && typeof tool.description !== 'string') fail('tool_description_invalid');
    if (tool.parameters !== undefined && !isRecord(tool.parameters)) fail('tool_parameters_invalid');
    // A plain-data copy, so a later change to the host's object cannot change a session already configured.
    return JSON.parse(JSON.stringify({
      type: 'function',
      name: tool.name,
      ...(tool.description !== undefined ? { description: tool.description } : {}),
      ...(tool.parameters !== undefined ? { parameters: tool.parameters } : {}),
    })) as LiveTrialFunctionTool;
  });
}

/**
 * Checks the injected values once and returns the session builder for `createLiveTransport({ sessionConfig })`. It ignores the
 * call grant on purpose: the service rejects an unknown field, so nothing about the device or the origin may enter the body, and
 * every session gets a fresh copy of the same body.
 */
export function createLiveTrialSessionConfig(input: LiveTrialConfigInput): () => Readonly<Record<string, unknown>> {
  if (!isRecord(input) || !isRecord(input.backend)) fail('config_invalid');
  const { voice } = input;
  const { reasoningEffort, verbosity } = input.backend;
  const body = Object.freeze({
    model: deploymentName(input.liveDeployment, 'live_deployment'),
    instructions: text(input.instructions, 'instructions'),
    ...(voice === undefined ? {} : { audio: { output: { voice: chosen(voice, isVoiceLiveVoice, 'voice') } } }),
    delegation: {
      type: 'responses',
      responses: {
        model: deploymentName(input.backend.deployment, 'backend_deployment'),
        instructions: text(input.backend.instructions, 'backend_instructions'),
        ...(reasoningEffort === undefined ? {} : { reasoning: { effort: chosen(reasoningEffort, isVoiceLiveReasoningEffort, 'reasoning_effort') } }),
        ...(verbosity === undefined ? {} : { text: { verbosity: chosen(verbosity, isVoiceLiveVerbosity, 'verbosity') } }),
        tools: functionTools(input.backend.tools),
        tool_choice: 'auto',
        parallel_tool_calls: true,
      },
    },
  });
  return () => structuredClone(body);
}
