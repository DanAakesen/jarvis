/**
 * The fixed words `pi.turn` may carry about a response and about why a turn failed. A provider picks its own status, stop
 * reason, message phase, event type and error code, and any of them can be a short plain token that is really an id, a name
 * or a piece of the request, so none is logged as sent: a word on these lists is kept and every other string becomes `other`.
 * This file imports only the brain's detail list, which imports nothing; the log allowlist (`logging.ts`) reads these lists,
 * so the gateway and the export boundary cannot drift apart.
 */
import { isBrainFailureDetail } from './brain/outcomes.js';

const other = 'other';

export const piResponseStatuses: ReadonlySet<string> = new Set(['completed', 'failed', 'in_progress', 'cancelled', 'queued', 'incomplete', other]);
export const piIncompleteReasons: ReadonlySet<string> = new Set(['max_output_tokens', 'content_filter', other]);
export const piMessagePhases: ReadonlySet<string> = new Set(['commentary', 'final_answer', other]);

const eventActions: Record<string, readonly string[]> = {
  output_item: ['added', 'done'],
  content_part: ['added', 'done'],
  output_text: ['delta', 'done', 'annotation.added'],
  refusal: ['delta', 'done'],
  function_call_arguments: ['delta', 'done'],
  reasoning_summary_part: ['added', 'done'],
  reasoning_summary_text: ['delta', 'done'],
  reasoning_text: ['delta', 'done'],
  mcp_call_arguments: ['delta', 'done'],
  mcp_call: ['in_progress', 'completed', 'failed'],
  mcp_list_tools: ['in_progress', 'completed', 'failed'],
  file_search_call: ['in_progress', 'searching', 'completed'],
  web_search_call: ['in_progress', 'searching', 'completed'],
  code_interpreter_call: ['in_progress', 'interpreting', 'completed'],
  code_interpreter_call_code: ['delta', 'done'],
  image_generation_call: ['in_progress', 'generating', 'partial_image', 'completed'],
  custom_tool_call_input: ['delta', 'done'],
};
/** The Responses stream's own event types. A type this server has not heard of is `other`, however plain it looks. */
export const piStreamEventTypes: ReadonlySet<string> = new Set([
  'error', other, 'response.created', 'response.in_progress', 'response.queued', 'response.completed', 'response.failed', 'response.incomplete',
  ...Object.entries(eventActions).flatMap(([family, actions]) => actions.map(action => `response.${family}.${action}`)),
]);

const gatewayOwnDetails: ReadonlySet<string> = new Set([
  'no_final_reply', 'unexpected_error', 'turn_deadline', 'no_visual_description', 'budget_cap_unreadable',
  'response.failed', 'response.incomplete', 'error', 'failed', 'incomplete', 'cancelled',
]);
const budgetDetail = /^spent_\d{1,7}\.\d{2}_of_\d{1,7}_dkk$/u;
/** The gateway's own short reason for a failed turn, or a provider error code the brain already names; the same list the brain's `errorDetail` reads. */
export const isTurnFailureDetail = (value: unknown): value is string =>
  typeof value === 'string' && (isBrainFailureDetail(value) || gatewayOwnDetails.has(value) || budgetDetail.test(value));

const known = (words: ReadonlySet<string>) => (value: unknown): string | undefined =>
  typeof value !== 'string' ? undefined : words.has(value) ? value : other;

/** Each maps a value from the provider to one of its list or `other`, and anything that is not a string to nothing. */
export const responseStatusWord = known(piResponseStatuses);
export const incompleteReasonWord = known(piIncompleteReasons);
export const messagePhaseWord = known(piMessagePhases);
export const streamEventWord = known(piStreamEventTypes);
export const turnFailureDetail = (value: unknown): string | undefined =>
  typeof value !== 'string' ? undefined : isTurnFailureDetail(value) ? value : other;
