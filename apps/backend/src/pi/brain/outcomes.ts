/**
 * What the brain reports about itself, in its own fixed words. This file imports nothing at runtime: the log allowlist
 * (`logging.ts`) reads these lists, so the loop and the export boundary cannot drift apart.
 */

export const brainGatewayStages = [
  'conversation', 'context', 'activation', 'prepare', 'credentials', 'response_headers', 'response_body',
  'stream', 'client_calls', 'continuation', 'retry_wait', 'complete',
] as const;
export type BrainGatewayStage = (typeof brainGatewayStages)[number];

// A provider can put arbitrary text in its error code, including something that looks like a short label.
const brainFailureDetails = new Set([
  'token_unavailable', 'connect_timeout', 'connect_failed', 'no_conversation', 'no_stream', 'stream_broke',
  'stream_ended_without_completed', 'background_budget_reservation', 'background_continuation_budget', 'client_call_without_id', 'too_many_client_calls',
  'client_tool_round_limit', 'brain_deadline', 'brain_wake_failed', 'unverified_model_pricing', 'server_error', 'temporarily_unavailable',
  'timeout', 'rate_limit', 'rate_limit_exceeded', 'too_many_requests', 'content_filter', 'other',
  'direct_transport_not_configured', 'direct_model_not_configured', 'instructions_unavailable', 'malformed_response',
  'incomplete_response', 'empty_response', 'refused', 'max_output_tokens', 'reduced_response_truncated', 'served_model_mismatch',
]);
export const isBrainFailureDetail = (value: unknown): value is string =>
  typeof value === 'string' && (brainFailureDetails.has(value) || /^http_[1-5]\d\d$/u.test(value));

/** What one pass of the ticker decided. `idle` and `active_activation` are not here: they never looked at the queue. */
export const brainTickOutcomes = [
  'off', 'paused', 'no_sources', 'empty', 'spaced', 'daily_budget', 'daily_cap', 'paced', 'budget_exhausted', 'quiet_hours',
  'policy_changed', 'filtered', 'watches_unavailable', 'digest_reserved', 'waiting', 'route_blocked', 'claim_lost', 'done', 'reflected', 'failed',
  'stopped',
] as const;
export type BrainTickOutcome = (typeof brainTickOutcomes)[number];

/**
 * Why a wake was refused, in plain words: today's allowance for background wakes is spent, the monthly cap is reached, the
 * daily turn fuse has blown, the day's pace has not opened the next ordinary wake, or the last wake was less than the
 * minimum gap ago. `pi.brain_tick` carries it as `refusedBy`.
 */
export const wakeRefusals = {
  daily_budget: 'daily_allowance', budget_exhausted: 'monthly_cap', daily_cap: 'fuse', paced: 'pace', spaced: 'gap',
} as const satisfies Partial<Record<BrainTickOutcome, string>>;
export type WakeRefusal = (typeof wakeRefusals)[keyof typeof wakeRefusals];
export const refusedBy = (outcome: string): WakeRefusal | undefined =>
  Object.hasOwn(wakeRefusals, outcome) ? wakeRefusals[outcome as keyof typeof wakeRefusals] : undefined;

/** Why a sweep or wake ended, or what a wake needed besides the model and could not do: the only reasons `pi.brain` may carry. */
export const brainLogReasons = [
  'done', 'scheduled_done', 'failed', 'cancelled', 'timeout',
  'pi_not_configured', 'pi_budget_exhausted', 'pi_unavailable', 'pi_timeout', 'pi_failed', 'pi_unsupported',
  'background_off', 'paused', 'no_sources', 'daily_cap', 'daily_budget', 'paced', 'budget_exhausted', 'quiet_hours', 'policy_changed', 'spaced', 'urgent_spacing_bypass',
  'unverified_model_pricing', 'response_budget_reduced',
  'satisfied_by_active_activation', 'situation_sources_unavailable',
  'digest_reserved', 'inbox_review_failed', 'decision_log_pending', 'budget_notice_failed', 'watches_unavailable', 'spend_record_failed', 'turn_delivery_record_failed', 'watch_cost_not_recorded', 'watch_retry_failed', 'feedback_unavailable',
  'morning_message_missing', 'morning_delivery_failed', 'finding_pending', 'priority_unavailable',
  'action_receipt_stored', 'action_receipt_delivery_failed', 'action_receipt_abandoned',
  'held_outreach_returned', 'held_notice_sent', 'held_notice_failed', 'x_unread_notice_sent', 'x_unread_notice_failed',
  'claim_lost', 'reservation_release_failed', 'route_blocked', 'route_unreadable', 'route_paused', 'route_unsupported', 'route_changed', 'aborted', 'legacy_effect_unresolved',
  'owner_stopped',
] as const;
export type BrainLogReason = (typeof brainLogReasons)[number];

/** What a completed reflection did with the Vault map (`VaultMapOutcome` in reflection.ts), the only map words `pi.reflection` exports. */
export const vaultMapOutcomes = new Set([
  'off', 'read_failed', 'no_sources', 'kept', 'not_selected', 'sources_changed', 'refused', 'write_failed', 'unchanged', 'written',
] as const);

export const reflectionFailureReasons = new Set([
  'read_inputs', 'model_request', 'validate_proposal', 'write_profile', 'save_memory', 'advance_cursor',
  'reflection_json_invalid', 'reflection_shape_invalid', 'reflection_about_me_invalid', 'reflection_memories_invalid',
  'reflection_profile_source_invalid', 'reflection_memory_source_invalid', 'reflection_sensitive_memory_refused',
  'reflection_empty_profile_refused', 'reflection_profile_credential_refused',
]);
