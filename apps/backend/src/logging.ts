import { Writable } from 'node:stream';
import pino from 'pino';
import type { Contracts } from 'applicationinsights';
import type { BackendConfig } from './config.js';
import {
  failureCopy,
  reasoningEfforts,
  systemSmokeCheckIds,
  uiNavigationCommands,
  uiNavigationPlatforms,
  uiNavigationReceiptOutcomes,
  urgentSpacingBypassReasons,
} from '@jarvis/contracts';
import { safeSmokeReason } from './system-status.js';
import { sanitizeManagedProviderCause } from './managed-provider-cause.js';
import { voiceStages, voiceTimeoutStages, voiceEventTypes } from './voice/diagnostics.js';
import { MAI_FAILURE_CAUSES } from './voice/mai-transcription.js';
import { MAI_ERROR_CODES, MAI_ERROR_PARAMS, MAI_ERROR_STATUSES, MAI_ERROR_TYPES } from './voice/mai-error-classification.js';
import { WINDOWS_VOICE_CONTROL_TIMING_OUTCOMES } from './voice/windows-control-timing.js';
import { brainGatewayStages, brainLogReasons, brainTickOutcomes, isBrainFailureDetail, reflectionFailureReasons, vaultMapOutcomes, wakeRefusals } from './pi/brain/outcomes.js';
import { sourceIds } from './proactive/types.js';
import { safeRateLimitMessages } from './pi/rate-limit.js';
import { allTurnKinds } from './pi/store.js';
import { tiboCheckpointCauses, tiboRejectionKeys, tiboStreamStates } from './proactive/tibo-reset-stream.js';
import { outreachRefusalCodes } from './proactive/events/event-queue.js';
import { budgetCheckFailures, budgetCheckOutcomes } from './operations/budget-alert.js';
import { azureUsageFailures, azureUsagePeriods } from './operations/azure-cost.js';
import { foundryJsonCompletionFailureReasons } from './core/approval-interpreter-foundry.js';
import { foundryAgentIdPattern } from './core/foundry-agents.js';
import { piSettingsSyncFailureReasons } from './pi/settings.js';
import { isTurnFailureDetail, piIncompleteReasons, piMessagePhases, piResponseStatuses, piStreamEventTypes } from './pi/turn-log-words.js';

// This is the external export boundary, replaced by an offline sink in tests.
export interface TelemetrySink {
  trackTrace(trace: Contracts.TraceTelemetry): void;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
}

export async function createTelemetry(connectionString?: string): Promise<TelemetrySink | undefined> {
  if (connectionString === undefined) return undefined;
  const { TelemetryClient } = await import('applicationinsights');
  const client = new TelemetryClient(connectionString, { useGlobalProviders: false });
  client.config.enableUseDiskRetryCaching = false;
  client.initialize();
  return client;
}

const failureEvents = new Set([
  'mail.queue_unavailable', 'mail.receipt_event_unavailable',
  'proactive.failed', 'image_generation.failed',
  'proactive.todo_writer',
  'daily.gym_log',
  'Background job visibility read failed', 'Background job dismissal failed', 'Background job dismissal import failed',
  'daily.mcp_operation_failed', 'daily.mcp_audit_failed', 'tool.audit_failed',
  'sandbox_heartbeat.poll_failed', 'sandbox_heartbeat.configuration_missing', 'factory_worker.mailbox_failed',
  'budget_alert.check_failed', 'task_event_archive.failed', 'project_policy.confirmation_failed',
  'project_policy.recheck_failed', 'usage.billing_refresh_failed', 'usage.live_unavailable',
  'dispatcher.operation_failed', 'github.checks_loop_recovery_failed', 'pc.status_update_failed',
  'google.refresh_token_expired_alert_unavailable', 'google.refresh_token_expired_alert_persistence_failed',
  'google.calendar_batch_item_failed',
  'groceries.request_failed', 'groceries.wake_unavailable',
  'daily.health_processing_retry',
  'telemetry.close_failed', 'server.shutdown_failed', 'request.failed', 'connection.upgrade_failed',
  'attachment.extraction_failed',
  'codex.image_cancel_failed', 'codex.image_session_cleanup_failed', 'conversation_attachments.cleanup_failed',
  'conversation_summary.read_failed', 'conversation_summary.save_failed',
  'credentials.codex_renewal_failed', 'credentials.copilot_check_failed', 'credentials.github_app_status_failed',
  'factory.board_project_lookup_failed', 'factory.board_read_failed', 'factory.board_task_event_failed',
  'voice.settings_refresh_failed', 'voice.identity_settings_unavailable',
  'factory.board_webhook_update_failed', 'factory.issue_backfill_failed', 'factory.issue_create_failed',
  'factory.issue_executor_handoff_failed', 'factory.release_data_read_failed', 'factory.release_graph_read_failed',
  'factory.task_submission_claim_failed', 'factory.linked_task_create_failed', 'factory.task_submission_result_failed',
  'factory.release_project_lookup_failed', 'factory.release_timeline_unavailable', 'factory.release_capture_failed',
  'factory.release_evidence_unavailable', 'folio.delete_failed', 'folio.open_failed',
  'folio.job_result_open_failed', 'folio.search_failed',
  'activitykit.push_not_accepted', 'activitykit.push_unavailable', 'activitykit.snapshot_unavailable',
  'activitykit.push_retry_exhausted', 'activitykit.registration_unavailable',
  'approval_notification.push_not_accepted', 'approval_notification.push_unavailable',
  'approval_notification.delivery_unavailable', 'approval_notification.registration_unavailable',
  'approval_notification.persistence_unavailable', 'approval_notification.reconciliation_timeout',
  'approval_notification.accepted_outcome_unavailable',
  'reply_notification.delivery_unavailable',
  'reply_notification.delivery_outcome', 'reply_notification.persistence_unavailable',
  'folio.update_failed', 'github.delivery_policy_evaluation_failed', 'github.installation_token_failed',
  'github.issue_progress_failed', 'github.issue_start_failed', 'github.repository_list_failed',
  'github.repository_management_failed', 'github.webhook_delivery_store_failed', 'github.webhook_mapping_failed',
  'github.webhook_secret_unavailable', 'github.webhook_signature_invalid', 'github.webhook_workflow_unavailable',
  'memory.embedding_backfill_failed', 'memory.vault_forget_failed', 'models.deployment_operation_failed',
  'models.deployment_request_failed', 'pi.settings_read_failed', 'pi.settings_update_failed',
  'phone.call_answer_failed', 'phone.call_callback_processing_failed',
  'phone.call_cleanup_failed', 'phone.call_media_cleanup_failed', 'phone.call_shutdown_cleanup_failed',
  'phone.incoming_call_processing_failed', 'phone.status_unavailable', 'phone.transcript_persistence_failed',
  'phone.voice_connection_failed', 'task_status_notification.failed',
  'usage.embedding_tokens_unavailable', 'voice.memory_settings_unavailable',
  'voice.partial_reflex_failed', 'voice.personality_settings_unavailable',
  'voice.session_persistence_failed', 'voice.transcript_persistence_failed',
  'health_host_shutdown_failed', 'health_host_configuration_or_startup_failed',
  'workspace_artifact.html_open_url_failed', 'workspace_artifact.html_pin_failed',
  'calendar.events_failed', 'workspace_artifact.html_read_failed', 'workspace_artifact.image_read_failed',
  'workspace_artifact.image_upload_failed', 'workspace_pins.list_failed', 'workspace_pins.pin_failed',
  'workspace_pins.unpin_failed',
]);
const errorKinds = new Set(['http', 'auth', 'timeout', 'aborted', 'transport', 'protocol', 'internal']);

/** The class of a thrown value, for diagnostics: a code identifier such as `RequestError` or `TypeError`, never its message. */
export function errorClassName(error: unknown): string {
  const name = error instanceof Error
    ? error.constructor.name
    : error === null ? 'null' : typeof error === 'object' ? 'Object' : typeof error;
  return /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(name) ? name : 'Error';
}

export function safeErrorFields(error: unknown): { kind: string; statusCode?: number } {
  const details = error !== null && typeof error === 'object' ? error as Record<string, unknown> : {};
  const kind = typeof details.kind === 'string' && errorKinds.has(details.kind)
    ? details.kind
    : details.name === 'TimeoutError' ? 'timeout' : details.name === 'AbortError' ? 'aborted' : 'internal';
  const statusCode = details.statusCode ?? details.status;
  return {
    kind,
    ...(typeof statusCode === 'number' && Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599
      ? { statusCode } : {}),
  };
}

const ownerSessionEvents = new Set([
  'owner_session.created', 'owner_session.revoked', 'owner_session.rejected', 'owner_session.refresh_failed',
  'owner_session.boot_revoke',
]);

// The experimental, opt-in Live trial host entry: a call opened, an offer answered, a call ended, the Foundry sideband dropping or
// recovering, an epoch ending, Foundry's cumulative usage and its `session.closed`, a Foundry session the broker reported as orphaned
// and how each attempt and its close ended, how a typed press and its answer were saved, what a device stop receipt came to, and the
// stages of what Dan shares (shared, delegated, called, answered, spoken) as counts and fixed words.
const liveEntryEvents = new Set([
  'voice.live_entry.opened', 'voice.live_entry.offer', 'voice.live_entry.ended', 'voice.live_entry.failed',
  'voice.live_entry.progress',
  'voice.live_entry.orphan_reported', 'voice.live_entry.orphan_attempt', 'voice.live_entry.orphan_closed',
  'voice.live_entry.orphan_unconfirmed', 'voice.live_entry.close_unconfirmed', 'voice.live_entry.sideband', 'voice.live_entry.epoch_ended',
  'voice.live_entry.session_usage', 'voice.live_entry.session_closed',
  'voice.live_entry.error', 'voice.live_entry.typed_error', 'voice.live_entry.send_failed',
  'voice.live_entry.close_failed', 'voice.live_entry.conversation_end_failed', 'voice.live_entry.typed_saved',
  'voice.live_entry.typed_refused', 'voice.live_entry.typed_answer', 'voice.live_entry.device_stop',
  'voice.live_entry.typed_undispatched', 'voice.live_entry.typed_undispatched_failed', 'voice.live_entry.typed_stop',
  'voice.live_entry.typed_handoff', 'voice.live_entry.typed_speech', 'voice.live_entry.typed_delegation', 'voice.live_entry.proactive_context_unavailable',
  'voice.live_entry.windows_context', 'voice.live_entry.home_briefing', 'voice.live_entry.answer_stored', 'voice.live_entry.speech_stored',
  'voice.live_entry.shared_view', 'voice.live_entry.device_stop_not_sent', 'voice.live_entry.typed_picture',
  'voice.live_entry.typed_boundary', 'voice.call_presence_failed',
]);

const events = new Set([
  ...failureEvents,
  ...liveEntryEvents,
  'request.started', 'request.completed', 'request.origin_denied', 'request.auth_denied',
  ...ownerSessionEvents,
  'server.listening', 'server.stopping', 'server.stopped', 'server.failed',
  'database.ready', 'database.not_configured',
  'telemetry.stdout_only', 'telemetry.export_failed',
  'mail.list', 'mail.detail', 'mail.presentation', 'mail.draft_unreadable',
  'sandbox_heartbeat.decision', 'task_reconciliation.decision', 'voice.reflex_metrics',
  'voice.partials_unavailable', 'chat.latency', 'chat.agent_session', 'memory.embedding', 'vault.index', 'vault.write',
  'vault.title_backfill',
  'inbox.write', 'inbox.tool', 'inbox.index_unavailable', 'inbox.triage', 'inbox.nudge',
  'pc_act.step', 'pc_act.document_stop', 'browser_do.verification_failed', 'browser_do.opened_unverified', 'browser_do.open_receipt',
  'browser_do.fast_open', 'reflex.decision', 'app.open_step', 'app.literal_write', 'windows_browser.operation', 'ui_navigation.command', 'voice.windows_context',
  'voice.control_timing', 'voice.ask_dispatch',
  'voice.proactive_context_unavailable', 'voice.credential_refresh_failed',
  'vision.watch', 'visual.path', 'health.meal_estimate',
  'conversation.reply_failed', 'voice.connection_failed', 'voice.upstream_closed', 'voice.upstream_error',
  'voice.upstream_event_error', 'voice.turn_timing', 'voice.pi_turn', 'voice.fast_path_turn', 'chat.fast_path_turn', 'pi.turn', 'pi.budget_unreadable', 'pi.budget_cap_unreadable',
  'pi.stream_failed', 'pi.stream_retry', 'pi.stream_cancelled', 'pi.harness_item', 'pi.mcp_list_failed', 'pi.mcp_call_failed', 'pi.mcp_tool',
  'pi.brain', 'pi.brain_tick', 'pi.brain_state', 'pi.brain_run', 'pi.reflection',
  'pi.home_briefing', 'pi.home_briefing_unavailable', 'home.generation', 'home.briefing_read',
  'pi.unbacked_action_claim',
  'pi.turn_record_failed', 'pi.usage_record_failed', 'pi.mark_warm_failed', 'pi.situation_stale_failed', 'pi.conversation_cleanup_failed',
  'pi.settings_updated', 'pi.settings_synced', 'pi.settings_sync_failed',
  'pi.smoke_failed', 'pi.watches', 'pi.rehearsal', 'pi.rehearsal_failed', 'pi.rehearsal_listener_unavailable',
  'weather.phase',
  'pc.command_timing', 'pc.wake_word',
  'voice.session_stage', 'voice.stage_timeout', 'voice.session_summary', 'voice.late_session_ended',
  'voice.late_session_cleanup_failed', 'watch_transcription.stage',
  'voice.tool_budget_attempt', 'voice.tool_budget_selected', 'voice.tool_budget_exhausted',
  'voice.tool_budget_probe',
  'voice.delegation_received', 'voice.owner_group_persisted', 'voice.did_not_catch', 'voice.pi_turn_started',
  'voice.typed_input', 'voice.response_create_unanswered', 'voice.response_terminal_missing', 'voice.response_create_released', 'voice.response_ownership_ambiguous', 'voice.response_ownership_uncertain', 'voice.response_metadata_not_echoed',
  'windows.control_refused', 'voice.owner_input_waiting_on_announcement_binding', 'voice.owner_turn_answered_without_tool',
  'voice.activity_published', 'voice.playback_interrupted', 'voice.playback_receipt',
  'voice.work_stopped', 'voice.resume_covered', 'voice.typed_press_unsaved', 'voice.typed_press_undispatched', 'voice.typed_correction',
  'voice.mai_transcription_failed', 'phone.mai_transcription_failed', 'voice.mai_credential_refresh_failed',
  'voice.mai_wait_outcome', 'voice.mai_session_summary',
  'credentials.codex_renewal', 'dispatcher.start_failed',
  'tool.invalid_arguments', 'tool.execution_failed', 'decision.provider_unavailable', 'approval.interpreted',
  'foundry.json_completion_failed',
  'factory.issue_create_outcome_uncertain',
  'factory.board_phase', 'factory.board_read_timing', 'factory.board_invalidated',
  'factory.test_verdict', 'factory.test_verdict_failed', 'factory.test_verdict_recovery_failed',
  'system.smoke_check',
  'proactive.reminder_plan', 'proactive.reminder_tick', 'proactive.alert', 'proactive.billing', 'proactive.tibo_stream',
  'budget_alert.checked',
  'health.home_goal_unavailable',
  'proactive.events', 'proactive.events_disabled', 'proactive.event_model_failed', 'proactive.event_producer',
  'proactive.event_source', 'proactive.repository_events_closed', 'pi.priority',
  'phone.call_callback_processed', 'phone.incoming_call_rejected', 'phone.session_started',
]);

export function isRegisteredLogEvent(event: string): boolean {
  return events.has(event);
}

/**
 * Historical logs are untrusted. Reuse the export allowlist, then omit free text and identifiers. The exception is an
 * activation's id: a server-generated UUID that ties a wake to its ledger turn.
 */
export function safeHistoricalLogFields(input: Record<string, unknown>): Record<string, unknown> {
  const categories = new Set([
    'kind', 'method', 'reason', 'phase', 'stage', 'lastStage', 'outcome', 'decision', 'status', 'terminalStatus',
    'language', 'scope', 'source', 'channel', 'closedBy', 'family', 'verdict', 'cachePath',
    'sessionStartType', 'part', 'provider', 'intent', 'confidence', 'command', 'action',
    'errorCode', 'errorType', 'param', 'state', 'rung', 'toolBudgetRung', 'probe', 'folder', 'fallbackReason',
    'event', 'code', 'server', 'tool', 'azureCatalogue', 'providerMessage',
    'errorClass', 'surface', 'model', 'reasoningEffort', 'configuredModel', 'configuredEffort', 'costStatus', 'trigger', 'activationType', 'activationSource', 'activationId', 'classes', 'notification', 'holdCode', 'refusalCodes',
  ]);
  if (input.msg === 'health.home_goal_unavailable') categories.add('goal');
  return Object.fromEntries(Object.entries(safeFields(input, true)).filter(([key, value]) =>
    typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) ||
    (typeof value === 'string' && categories.has(key))));
}

/** How a Windows internal-browser frame ended: sent or not, a receipt, its fixed client reason, or no receipt. */
const windowsBrowserOutcomes = new Set([
  'ok', 'failed', 'unsent', 'timeout', 'cancelled', 'client_cancelled', 'revoked', 'disconnected',
  'sharing_ended', 'widget_mode', 'tab_limit', 'pane_unavailable', 'tab_unavailable', 'invalid_address',
  'action_unavailable', 'tab_exists', 'page_changed', 'confirmation_required', 'covered', 'blocked',
  'expired', 'load_failed', 'superseded',
]);

/** Tries one budget check run used (#2518); the monitor stops at four. */
const budgetCheckAttempts = (value: unknown) => Number.isInteger(value) && Number(value) >= 1 && Number(value) <= 10;

// Apply an allowlist before either stdout or Application Insights sees a record.
// Headers, bodies, URLs, query strings, arbitrary messages and errors are discarded.
const authDenialReasons = new Set([
  'missing_token', 'malformed_authorization', 'duplicate_authorization', 'invalid_token', 'principal_not_allowed_on_route',
]);
// Why an owner session request was refused; mirrors ownerSessionAuditReasons in auth/session/audit.ts.
const ownerSessionReasons = new Set([
  'disabled', 'malformed', 'unknown_session', 'secret_mismatch', 'revoked', 'idle_expired', 'absolute_expired',
  'owner_mismatch', 'store_unavailable', 'throttled', 'rate_limited', 'forbidden',
]);
const heartbeatDecisions = new Set([
  'queued', 'running', 'completed', 'crashed', 'idle_expired', 'needs_attention',
  'paused', 'pause_unchanged', 'cancelled', 'cancelling', 'interrupted', 'unknown',
  'unchanged', 'confirm_failure', 'persistence_failed', 'poll_failed',
]);
const reconciliationStatuses = new Set([
  'queued', 'running', 'completed', 'failed', 'cancelled', 'needs_attention', 'cancelling', 'interrupted',
  'paused', 'unknown', 'unavailable', 'Ready', 'Running', 'PauseRequested', 'Paused', 'NeedsAttention',
  'Done', 'Cancelled', 'task_missing',
]);
const reconciliationDecisions = new Set([
  'reconciliation_failed', 'runner_alive', 'needs_attention', 'unchanged', 'done', 'task_missing',
  'runner_status_unavailable', 'runner_session_mismatch', 'ended_session_still_running',
  'completed_without_verified_delivery', 'foundry_queued', 'foundry_running', 'foundry_completed',
  'foundry_failed', 'foundry_cancelled', 'foundry_needs_attention', 'foundry_cancelling',
  'foundry_interrupted', 'foundry_paused', 'foundry_unknown',
  'Ready', 'Running', 'PauseRequested', 'Paused', 'NeedsAttention', 'Done', 'Cancelled',
]);
const chatLatencyPhases = new Set([
  'reflex_targets', 'jev', 'reflex_action', 'agent_first_byte', 'turn_first_token', 'turn_answer_text', 'turn_complete',
  'chat_history_verification', 'chat_context', 'tool_catalogue', 'settings',
  'turn_context', 'prompt_build', 'model_coordination', 'model_request', 'model_first_delta',
  'model_to_first_delta', 'agent_pre_model', 'agent_first_delta', 'agent_auth', 'session_start',
  'model_auth_max', 'model_request_max',
]);
const windowsCommandTerminalStatuses = new Set([
  'completed', 'missing', 'ambiguous', 'unsupported', 'stale', 'refused', 'failed', 'unverified',
]);
const reflexReasons = new Set([
  'executed', 'unavailable', 'cancelled', 'not_addressed', 'not_action', 'incomplete_command',
  'low_confidence', 'confirmation_required', 'no_target', 'unsafe_target', 'unauthorized',
  'audit_unavailable', 'invalid_arguments', 'execution_failed', 'refused', 'error',
  'already_executed', 'shared_context_required', 'billing', 'auth', 'rate_limited', 'timeout',
  'invalid_answer', 'network_error', 'partial_request', 'app_opens_selected',
  ...windowsCommandTerminalStatuses,
]);
const appGateBands = new Set(['missing', '<0.5', '0.5–0.8', '0.8–0.9', '≥0.9']);
const visualPathReasons = new Set([
  'image_attached', 'image_request_accepted', 'image_context_limit',
  'image_accepted', 'image_rejected', 'image_timeout', 'image_unavailable',
  'frame_unavailable', 'frame_missing', 'budget_exhausted', 'budget_unavailable', 'legacy_agent',
  'image_input_unverified', 'timeout', 'daily_limit', 'frame_rate_limited', 'capture_failed',
  'camera_off', 'permission_denied', 'not_supported', 'session_ended', 'vision_failed',
]);
const boardReadStages = new Set(['project', 'token', 'source', 'task', 'release', 'response']);
const boardReadReasons = new Set([
  'request_failed', 'timeout', 'cancelled', 'transport_failed', 'invalid_response',
  'response_too_large', 'result_limit', 'incomplete_response', 'invalid_token_lifetime',
  'invalid_token_permissions', 'unexpected',
]);
const boardReadOutcomes = new Set(['success', 'failure', 'not_found', 'unavailable']);
const boardCachePaths = new Set(['not_started', 'cache_hit', 'shared_wait', 'source_load']);
const boardInvalidationOrigins = new Set(['task_event', 'github_webhook']);
const approvalFamilies = new Set(['calendar', 'mail', 'factory', 'github', 'vault_export']);
const approvalVerdicts = new Set(['approve', 'decline', 'neither']);
const approvalPaths = new Set(['fast', 'model', 'failed']);
const foundryJsonCompletionReasons = new Set<string>(foundryJsonCompletionFailureReasons);
/** Why a PI turn failed, in our own words: the only vocabulary `pi.stream_failed` and `pi.stream_retry` may carry as a reason. */
const piStreamReasons = new Set([
  'foundry_response_failed', 'stream_ended_without_completed', 'stream_broke', 'approval_or_function_call_item',
  'no_stream', 'no_conversation', 'cancel_no_response_id', 'cancel_request_failed', 'deadline_notice_failed',
  'brain_wake_failed', 'client_tool_round_limit',
  'http_rate_limited',
]);
const piClientToolOutcomes = new Set(['answered_default', 'answered_task_client_owned', 'approved']);
/** The brain's own words for what a pass decided and why a sweep or wake ended: the only vocabularies `pi.brain_tick` and `pi.brain` may carry. */
const piBrainStages = new Set<string>(brainGatewayStages);
const piBrainTickOutcomes = new Set<string>(brainTickOutcomes);
const piBrainReasons = new Set<string>(brainLogReasons);
const piWakeRefusals = new Set<string>(Object.values(wakeRefusals));
const piBrainNotificationStates = new Set(['queued', 'disabled', 'existing']);
const piOutreachRefusalCodes = new Set<string>(outreachRefusalCodes);
const piUrgentBypassReasons = new Set<string>(urgentSpacingBypassReasons);
/** Where a proactive scheduler or manual check failed: the only vocabulary `proactive.failed` may carry as a stage. */
const proactiveFailureStages = new Set([
  'startup', 'slot', 'run', 'run_finish', 'event_tick', 'manual_run', 'manual_run_finish',
]);
/** The kinds of turn the PI ledger records: the only vocabulary `pi.turn_record_failed` and `pi.usage_record_failed` may carry. */
const piTurnKinds = new Set<string>(allTurnKinds);
/** What a proactive push alert was about; `proactive.alert` lists them, comma-separated. */
const proactiveAlertClasses = new Set(['deadline_24h', 'calendar_clash', 'travel_disruption', 'insight']);
const streamStates = new Set<string>(tiboStreamStates);
const streamCheckpointCauses = new Set<string>(tiboCheckpointCauses);

/**
 * Which SQL Server error it was: its number, class, state and line, each a bounded integer, as `sqlErrorFields` reads them (#2527).
 * Nothing else: never a string, so no message, SQL text, procedure name or parameter value.
 */
function sqlErrorLogFields(input: Record<string, unknown>): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  const limits = { sqlNumber: 2_147_483_647, sqlClass: 25, sqlState: 255, sqlLine: 1_000_000 } as const;
  for (const [key, max] of Object.entries(limits)) {
    const value = input[key];
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max) fields[key] = value;
  }
  return fields;
}
/** Who owned a harness call, and which rule decided: `native` calls ran inside the harness and were never answered. */
const piHarnessCallClasses = new Set(['native', 'client_owned', 'unknown']);
const piHarnessCallRules = new Set([
  'result_item', 'own_output', 'later_output', 'final_output', 'last_item_unanswered', 'incomplete_item', 'replayed',
]);
/** Fixed vocabularies of `weather.phase`: the step, how it ended and which provider host it called. */
const weatherPhases = new Set(['geocode', 'forecast', 'home_location', 'report']);
const weatherOutcomes = new Set(['ok', 'timeout', 'network', 'http_status', 'invalid', 'too_large']);
const weatherHosts = new Set(['open-meteo-geocoding', 'open-meteo-forecast', 'natural-earth']);
const piStreamEvents = new Set(['response.failed', 'response.incomplete', 'error']);
/** Fixed vocabularies of `pi.mcp_tool`: how a door call ended, the channel of its turn, which provider's tool it ran and whether replays could be recognised. */
const piMcpOutcomes = new Set(['ok', 'refused', 'error']);
const piMcpChannels = new Set(['chat', 'voice', 'wake', 'smoke']);
const piMcpProviders = new Set(['local', 'gh_', 'az_']);
const piMcpReplayChecks = new Set(['on', 'no_id', 'id_reused']);
const uuidShape = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu;
/** Mirrors `browserVerificationFailureReasons` in `core/browser-agent.ts`. */
const browserVerificationReasons = new Set([
  'auth_unavailable', 'http_error', 'redirect', 'invalid_content_type',
  'response_too_large', 'empty_response', 'invalid_json', 'invalid_shape',
  'timeout', 'aborted', 'network_error',
]);
const browserSurfaces = new Set(['internal_browser', 'shared_internal_browser', 'chrome']);

const piAzureCatalogueStates = new Set([
  'idle', 'ready', 'stale', 'starting', 'unreachable', 'empty', 'not_configured', 'not_searched',
]);
/** The events whose text a reply was built from, as the gateway names them in `finalTextFrom` on `pi.turn`. */
const piFinalTextSources = new Set(['stream', 'text_done', 'part_done', 'item_done', 'final_output']);

export function isBackendRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(value);
}

function safeRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[\da-f-]{36}$/iu.test(value);
}

function safeBoardRoute(value: unknown): value is string {
  return typeof value === 'string' && /^\/[\w/:-]{0,100}$/u.test(value);
}

function safeBoardDuration(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 60_000;
}

const mailReasons = ['ok','cancelled','rate-limit','quota','throttled','insufficient-scope','api-disabled',
  'forbidden','credentials-expired','unavailable','not-found','rejected','too-large','invalid-response','permission',
  'account_changed','not_connected','missing','incomplete_content','invalid_content','unsupported_encoding','invalid_sender','stale_cursor','conflict','too_large'];

// Mail list and thread detail diagnostics: closed reason and source values, bounded counts, one boolean. Never an id, address or text.
function safeMailFields(input: Record<string, unknown>, counts: readonly string[]) {
  const fields: Record<string, unknown> = {};
  if (typeof input.stage === 'string' && ['session','cooldown','profile','list','thread','draft','complete'].includes(input.stage)) {
    fields.stage = input.stage;
  }
  if (typeof input.reason === 'string' && mailReasons.includes(input.reason)) fields.reason = input.reason;
  if (typeof input.source === 'string' && ['hit','shared','miss'].includes(input.source)) fields.source = input.source;
  if (typeof input.budget === 'boolean') fields.budget = input.budget;
  for (const key of counts) {
    const value = input[key];
    const max = key.endsWith('Ms') ? 600_000 : key === 'units' ? 100_000 : key === 'calls' ? 1_000 : 200;
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max) fields[key] = value;
  }
  return fields;
}

function safeFields(input: Record<string, unknown>, historical = false): Record<string, unknown> {
  if (input.msg === 'mail.list') {
    return safeMailFields(input, ['durationMs','profileMs','listMs','rows','hydrated','reused','vanished','calls','units']);
  }
  if (input.msg === 'mail.detail' || input.msg === 'mail.presentation') return safeMailFields(input, ['durationMs','calls','units']);
  // Which body format of a refused draft failed and why: closed words only, never an id, address or content.
  if (input.msg === 'mail.draft_unreadable') {
    const fields: Record<string, unknown> = {};
    if (typeof input.gap === 'string' && ['alternative','partial','unavailable','unrepresented'].includes(input.gap)) fields.gap = input.gap;
    if (Array.isArray(input.parts)) {
      fields.parts = input.parts.slice(0,8).filter(part => typeof part === 'string' &&
        /^(?:text|html):(?:incomplete|invalid|unsupported_encoding|too_large|missing)$/u.test(part));
    }
    return fields;
  }
  // Why Windows or Voice routing went the way it did (#2611): booleans, one closed source and a bounded count; never an id, text or tab.
  if (input.msg === 'windows.control_refused') {
    const fields: Record<string, unknown> = {};
    for (const key of ['piTurn', 'originBound', 'messageIdValid', 'ownerRequestBound', 'ownerMatches'] as const) {
      if (typeof input[key] === 'boolean') fields[key] = input[key];
    }
    return fields;
  }
  if (input.msg === 'voice.owner_input_waiting_on_announcement_binding') {
    const fields: Record<string, unknown> = {};
    if (input.channel === 'voice') fields.channel = input.channel;
    if (input.announcementSource === 'greeting' || input.announcementSource === 'status') {
      fields.announcementSource = input.announcementSource;
    }
    if (Number.isSafeInteger(input.waitingOwnerInputs) && Number(input.waitingOwnerInputs) >= 0 &&
        Number(input.waitingOwnerInputs) <= 1_000) fields.waitingOwnerInputs = input.waitingOwnerInputs;
    return fields;
  }
  if (input.msg === 'voice.owner_turn_answered_without_tool') {
    const fields: Record<string, unknown> = {};
    if (input.channel === 'voice') fields.channel = input.channel;
    if (input.language === 'en' || input.language === 'da') fields.language = input.language;
    if (input.toolCalls === 0) fields.toolCalls = 0;
    for (const key of ['windowsControlAvailable', 'uiNavigationAvailable', 'greetingNoteApplied'] as const) {
      if (typeof input[key] === 'boolean') fields[key] = input[key];
    }
    return fields;
  }
  // One contextual Jarvis UI navigation command (#2611): closed platform, action, outcome, decision flag, and elapsed ms only.
  if (input.msg === 'ui_navigation.command') {
    const fields: Record<string, unknown> = {};
    if ((uiNavigationPlatforms as readonly string[]).includes(String(input.platform))) fields.platform = input.platform;
    if ((uiNavigationCommands as readonly string[]).includes(String(input.action))) fields.action = input.action;
    if ((uiNavigationReceiptOutcomes as readonly string[]).includes(String(input.outcome))) fields.outcome = input.outcome;
    if (typeof input.decisionCalled === 'boolean') fields.decisionCalled = input.decisionCalled;
    if (Number.isSafeInteger(input.ms) && Number(input.ms) >= 0 && Number(input.ms) <= 600_000) fields.ms = input.ms;
    return fields;
  }
  // One Windows internal-browser frame (#2553): its fixed kind, how it ended and how long it took, so a receipt that never
  // came (timeout) is told apart from a refusal; never its tab, address, grant or page.
  if (input.msg === 'windows_browser.operation') {
    const fields: Record<string, unknown> = {};
    if (['open', 'inspect', 'act'].includes(String(input.kind))) fields.kind = input.kind;
    if (typeof input.outcome === 'string' && windowsBrowserOutcomes.has(input.outcome)) fields.outcome = input.outcome;
    if (Number.isSafeInteger(input.ms) && Number(input.ms) >= 0 && Number(input.ms) <= 600_000) fields.ms = input.ms;
    return fields;
  }
  // What a Live call showed of Dan's share (`live-share-diagnostics.ts`): a fixed stage, the epoch and our own words and counts. Never a
  // word Dan or the model said, an observation, a watch, a delegation or call id, or a session.
  if (input.msg === 'voice.live_entry.shared_view') {
    const fields: Record<string, unknown> = {};
    const pick = (key: string, allowed: readonly string[]) => {
      const value = input[key];
      if (typeof value === 'string' && allowed.includes(value)) fields[key] = value;
    };
    const tools = ['ask_jarvis', 'watch_for_change', 'report_observation', 'other'];
    pick('stage', ['share', 'delegation', 'call', 'result', 'spoke', 'overlap', 'late_input']);
    pick('source', ['camera', 'screen']);
    pick('state', ['started', 'stopped', 'revoked']);
    pick('target', ['client', 'responses']);
    pick('sharing', ['none', 'camera', 'screen', 'both']);
    pick('tool', tools);
    pick('after', tools);
    pick('then', ['stop_scroll', 'respond']);
    for (const key of ['status', 'reason'] as const) {
      const value = input[key];
      if (typeof value === 'string' && /^[a-z][a-z0-9_]{0,39}$/u.test(value)) fields[key] = value;
    }
    if (typeof input.watch === 'boolean') fields.watch = input.watch;
    if (Number.isSafeInteger(input.epoch) && Number(input.epoch) >= 1 && Number(input.epoch) <= 1_000) fields.epoch = input.epoch;
    for (const key of ['inputFragments', 'sinceInputMs', 'ms', 'ranOnMs', 'spokeMs', 'offsetMs', 'inputAudioMs', 'behindMs'] as const) {
      const value = input[key];
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 86_400_000) fields[key] = value;
    }
    return fields;
  }
  // One Live trial entry step: our own fixed words, the scope, the epoch and an error class. Never a session, grant, device, offer or endpoint.
  if (typeof input.msg === 'string' && liveEntryEvents.has(input.msg)) {
    const fields: Record<string, unknown> = {};
    if (input.msg === 'voice.live_entry.speech_stored' && input.outcome === 'voiced_answer' &&
        typeof input.transcriptGapMs === 'number' && Number.isSafeInteger(input.transcriptGapMs) &&
        input.transcriptGapMs >= 0 && input.transcriptGapMs <= 600_000) fields.transcriptGapMs = input.transcriptGapMs;
    if (input.scope === 'iphone' || input.scope === 'windows') fields.scope = input.scope;
    for (const key of ['reason', 'outcome', 'why', 'where', 'dispatch', 'stage', 'videoDirection'] as const) {
      const value = input[key];
      if (typeof value === 'string' && /^[a-z_]{1,40}$/u.test(value)) fields[key] = value;
    }
    if (Number.isSafeInteger(input.tokenMs) && Number(input.tokenMs) >= 0 && Number(input.tokenMs) <= 86_400_000) fields.tokenMs = input.tokenMs;
    if (Number.isSafeInteger(input.lagMs) && Math.abs(Number(input.lagMs)) <= 86_400_000) fields.lagMs = input.lagMs;
    if (typeof input.captionMs === 'number' && Number.isFinite(input.captionMs) &&
        input.captionMs >= 0 && input.captionMs <= 600_000) fields.captionMs = input.captionMs;
    if (typeof input.failure === 'string' && /^[A-Za-z0-9_]{1,60}$/u.test(input.failure)) fields.failure = input.failure;
    if (Number.isSafeInteger(input.epoch) && Number(input.epoch) >= 1 && Number(input.epoch) <= 1_000) fields.epoch = input.epoch;
    // How a close went: the attempt number, the HTTP status Foundry refused an attach with, the sideband's WebSocket close code, the
    // seconds Foundry reported (`seconds`, cumulative) and the seconds this host measured (`callSeconds`). Numbers only, never a body or a header.
    if (Number.isSafeInteger(input.attempt) && Number(input.attempt) >= 1 && Number(input.attempt) <= 10) fields.attempt = input.attempt;
    if (Number.isSafeInteger(input.attempts) && Number(input.attempts) >= 1 && Number(input.attempts) <= 10) fields.attempts = input.attempts;
    if (Number.isSafeInteger(input.httpStatus) && Number(input.httpStatus) >= 100 && Number(input.httpStatus) <= 599) fields.httpStatus = input.httpStatus;
    if (Number.isSafeInteger(input.closeCode) && Number(input.closeCode) >= 1_000 && Number(input.closeCode) <= 4_999) fields.closeCode = input.closeCode;
    for (const key of ['seconds', 'callSeconds'] as const) {
      const value = input[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 86_400) fields[key] = Math.round(value * 10) / 10;
    }
    for (const key of ['video', 'session', 'closeSent'] as const) {
      if (typeof input[key] === 'boolean') fields[key] = input[key];
    }
    return fields;
  }
  // A later Windows Voice context (#2553): only whether it was applied and why not; never the tab, origin or grant.
  if (input.msg === 'voice.windows_context') {
    const fields: Record<string, unknown> = {};
    if (safeRequestId(input.reqId)) fields.reqId = input.reqId;
    if (['shared', 'unshared', 'unbound', 'stale', 'refused'].includes(String(input.outcome))) fields.outcome = input.outcome;
    if (input.language === 'en' || input.language === 'da') fields.language = input.language;
    return fields;
  }
  // P0 Windows Voice control timing (#2581): single server monotonic clock durations and closed outcome only; zero IDs or payloads.
  if (input.msg === 'voice.control_timing') {
    const fields: Record<string, unknown> = {};
    if (Number.isSafeInteger(input.revision) && Number(input.revision) >= 1 && Number(input.revision) <= 10_000) {
      fields.revision = input.revision;
    }
    if (typeof input.deltaToDecisionMs === 'number' && Number.isSafeInteger(input.deltaToDecisionMs) &&
        input.deltaToDecisionMs >= -600_000 && input.deltaToDecisionMs <= 600_000) {
      fields.deltaToDecisionMs = input.deltaToDecisionMs;
    }
    for (const key of ['decisionMs', 'decisionToDispatchMs', 'dispatchToReceiptMs'] as const) {
      const value = input[key];
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 600_000) {
        fields[key] = value;
      }
    }
    if ((WINDOWS_VOICE_CONTROL_TIMING_OUTCOMES as readonly string[]).includes(String(input.outcome))) {
      fields.outcome = input.outcome;
    }
    for (const key of ['clientTimingNegotiated', 'quietShortened', 'prepReused'] as const) {
      if (typeof input[key] === 'boolean') fields[key] = input[key];
    }
    return fields;
  }
  if (input.msg === 'reply_notification.delivery_outcome') {
    const fields: Record<string, unknown> = {};
    if (['accepted', 'retry', 'failed', 'expired', 'invalid_token'].includes(String(input.outcome))) {
      fields.outcome = input.outcome;
    }
    if (Number.isSafeInteger(input.attempt) && Number(input.attempt) >= 1 && Number(input.attempt) <= 5) {
      fields.attempt = input.attempt;
    }
    if (Number.isInteger(input.statusCode) && Number(input.statusCode) >= 100 &&
        Number(input.statusCode) <= 599) fields.statusCode = input.statusCode;
    return fields;
  }
  if (input.msg === 'watch_transcription.stage') {
    const fields: Record<string, unknown> = {};
    if (safeRequestId(input.reqId)) fields.reqId = input.reqId;
    const stages = [
      'request_accepted', 'credential_verified', 'owner_authenticated', 'audio_received', 'token_requested',
      'token_acquired', 'recognizer_started', 'audio_written', 'session_started', 'speech_start_detected',
      'speech_end_detected', 'first_recognizing', 'first_recognized', 'recognizer_stopped',
      'recognizer_cancelled', 'cleanup_started', 'cleanup_finished', 'deadline_exceeded', 'completed',
      'recognizer_starting', 'recognizer_start_failed', 'recognizer_start_timeout', 'service_connected', 'service_disconnected',
      'transcription_requested', 'transcription_response',
    ];
    if (typeof input.stage === 'string' && stages.includes(input.stage)) fields.stage = input.stage;
    if (typeof input.lastStage === 'string' && stages.includes(input.lastStage)) fields.lastStage = input.lastStage;
    if (input.stage === 'first_recognized' && (input.language === 'da' || input.language === 'en')) fields.language = input.language;
    for (const key of ['audioBytes', 'audioMs', 'errorCode'] as const) {
      const value = input[key];
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) fields[key] = value;
    }
    if (typeof input.durationMs === 'number' && Number.isSafeInteger(input.durationMs) && input.durationMs >= 0) {
      fields.durationMs = input.durationMs;
    }
    if (typeof input.status === 'string' && ['success', 'failure', 'timeout'].includes(input.status)) {
      fields.status = input.status;
    }
    if (typeof input.reason === 'string' && [
      'end_of_stream', 'provider_cancelled', 'stop_awaiting_cancellation', 'early_stop', 'stop_grace_elapsed',
      'stop_without_result', 'client_disconnected', 'deadline_exceeded', 'completed', 'request_failed',
    ].includes(input.reason)) fields.reason = input.reason;
    return fields;
  }
  if (input.msg === 'voice.session_stage' || input.msg === 'voice.stage_timeout' ||
      input.msg === 'voice.session_summary' || input.msg === 'voice.tool_budget_attempt' ||
      input.msg === 'voice.tool_budget_selected' || input.msg === 'voice.tool_budget_exhausted' ||
      input.msg === 'voice.tool_budget_probe') {
    const fields: Record<string, unknown> = {};
    const nonnegative = (value: unknown): value is number =>
      typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
    if (safeRequestId(input.reqId)) fields.reqId = input.reqId;
    if (input.language === 'en' || input.language === 'da') fields.language = input.language;
    for (const key of [
      'elapsedMs', 'durationMs', 'timeoutMs', 'toolCount', 'totalBytes', 'toolBytes', 'instructionsBytes',
      'frameBytes', 'attempts', 'toolBudgetAttempts',
    ]) {
      if (nonnegative(input[key])) fields[key] = input[key];
    }
    for (const key of ['rung', 'toolBudgetRung']) {
      if (typeof input[key] === 'string' && /^R[0-5]$/u.test(input[key])) fields[key] = input[key];
      else if (key === 'toolBudgetRung' && input[key] === null) fields[key] = null;
    }
    if (['ready', 'timeout', 'error', 'closed'].includes(String(input.outcome))) fields.outcome = input.outcome;
    if (input.msg === 'voice.tool_budget_probe' &&
        ['full', 'no_proactive', 'no_daily', 'reduced_plus_copies'].includes(String(input.probe))) {
      fields.probe = input.probe;
    }
    if (typeof input.remembered === 'boolean') fields.remembered = input.remembered;
    if (typeof input.stage === 'string' &&
        (voiceStages.has(input.stage) || [...voiceTimeoutStages].some((stage) => stage === input.stage))) {
      fields.stage = input.stage;
    }
    if (typeof input.lastStage === 'string' && voiceStages.has(input.lastStage)) fields.lastStage = input.lastStage;
    if (['browser', 'upstream', 'relay', 'shutdown'].includes(String(input.closedBy))) fields.closedBy = input.closedBy;
    if (input.endReason === 'inactivity' || input.endReason === 'max_duration') fields.endReason = input.endReason;
    if (nonnegative(input.closeCode) && input.closeCode >= 1000 && input.closeCode <= 4999) {
      fields.closeCode = input.closeCode;
    }
    if (Array.isArray(input.stages)) fields.stages = input.stages.slice(0, voiceStages.size).flatMap((entry: unknown) => {
      if (entry === null || typeof entry !== 'object') return [];
      const { stage, elapsedMs } = entry as Record<string, unknown>;
      return typeof stage === 'string' && voiceStages.has(stage) && nonnegative(elapsedMs)
        ? [{ stage, elapsedMs }] : [];
    });
    if (Array.isArray(input.events)) {
      fields.events = [...new Set(input.events.filter((event: unknown) =>
        typeof event === 'string' && voiceEventTypes.has(event)))].slice(0, voiceEventTypes.size);
    }
    if (Array.isArray(input.largestTools)) fields.largestTools = input.largestTools.slice(0, 5).flatMap((tool: unknown) => {
      if (tool === null || typeof tool !== 'object') return [];
      const { name, bytes } = tool as Record<string, unknown>;
      return typeof name === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(name) && nonnegative(bytes)
        ? [{ name, bytes }] : [];
    });
    return fields;
  }
  if (input.msg === 'system.smoke_check') {
    const checkId = systemSmokeCheckIds.find((id) => id === input.checkId);
    if (!checkId) return {};
    const fields: Record<string, unknown> = { checkId };
    if (input.status === 'ok' || input.status === 'degraded' ||
        input.status === 'down' || input.status === 'unknown') fields.status = input.status;
    if (input.status === 'down' || input.status === 'degraded') {
      const reason = safeSmokeReason(checkId, input.reason);
      if (reason) fields.reason = reason;
    }
    return fields;
  }
  if (input.msg === 'factory.board_read_failed' || input.msg === 'factory.board_project_lookup_failed') {
    const fields: Record<string, unknown> = {};
    if (safeRequestId(input.reqId)) fields.reqId = input.reqId;
    if (safeBoardRoute(input.route)) fields.route = input.route;
    if (typeof input.stage === 'string' && boardReadStages.has(input.stage)) fields.stage = input.stage;
    if (typeof input.reason === 'string' && boardReadReasons.has(input.reason)) fields.reason = input.reason;
    if (typeof input.status === 'number' && Number.isInteger(input.status) &&
        input.status >= 100 && input.status <= 599) fields.status = input.status;
    if (typeof input.stale === 'boolean') fields.stale = input.stale;
    return fields;
  }
  if (input.msg === 'factory.board_phase') {
    const fields: Record<string, unknown> = {};
    if (safeRequestId(input.reqId)) fields.reqId = input.reqId;
    if (safeBoardRoute(input.route)) fields.route = input.route;
    if (typeof input.stage === 'string' && boardReadStages.has(input.stage)) fields.stage = input.stage;
    if (input.part === 'assemble' || input.part === 'serialize') fields.part = input.part;
    if (input.durationUnavailable === true) fields.durationUnavailable = true;
    else if (input.durationCensored === true) fields.durationCensored = true;
    else if (safeBoardDuration(input.durationMs)) fields.durationMs = input.durationMs;
    return fields;
  }
  if (input.msg === 'factory.board_read_timing') {
    const fields: Record<string, unknown> = {};
    if (safeRequestId(input.reqId)) fields.reqId = input.reqId;
    if (safeBoardRoute(input.route)) fields.route = input.route;
    if (typeof input.outcome === 'string' && boardReadOutcomes.has(input.outcome)) fields.outcome = input.outcome;
    if (typeof input.cachePath === 'string' && boardCachePaths.has(input.cachePath)) fields.cachePath = input.cachePath;
    if (typeof input.stale === 'boolean') fields.stale = input.stale;
    if (input.cacheElapsedUnavailable === true) fields.cacheElapsedUnavailable = true;
    else if (input.cacheElapsedCensored === true) fields.cacheElapsedCensored = true;
    else if (safeBoardDuration(input.cacheElapsedMs)) fields.cacheElapsedMs = input.cacheElapsedMs;
    if (Number.isInteger(input.statusCode) && Number(input.statusCode) >= 100 &&
        Number(input.statusCode) <= 599) fields.statusCode = input.statusCode;
    return fields;
  }
  if (input.msg === 'factory.board_invalidated') {
    const fields: Record<string, unknown> = {};
    if (typeof input.origin === 'string' && boardInvalidationOrigins.has(input.origin)) fields.origin = input.origin;
    if (typeof input.projectId === 'string' && /^[1-9]\d{0,18}$/u.test(input.projectId)) {
      fields.projectId = input.projectId;
    }
    if (Number.isSafeInteger(input.version) && Number(input.version) >= 1 &&
        Number(input.version) <= 1_000_000_000) fields.version = input.version;
    if (input.scope === 'all_projects') fields.scope = input.scope;
    if (safeRequestId(input.reqId)) fields.reqId = input.reqId;
    return fields;
  }
  if (input.msg === 'factory.test_verdict') {
    const fields: Record<string, unknown> = {};
    if (typeof input.projectId === 'string' && /^[1-9]\d{0,18}$/u.test(input.projectId)) fields.projectId = input.projectId;
    if (input.verdict === 'approved' || input.verdict === 'failed') fields.verdict = input.verdict;
    if (['saved', 'unchanged', 'unconfirmed', 'replaced', 'rejected'].includes(input.outcome as string)) fields.outcome = input.outcome;
    if (Number.isSafeInteger(input.attempts) && Number(input.attempts) >= 0 && Number(input.attempts) <= 1_000) {
      fields.attempts = input.attempts;
    }
    return fields;
  }
  if (input.msg === 'visual.path') {
    const fields: Record<string, unknown> = {};
    if (input.path === 'image' || input.path === 'caption') fields.path = input.path;
    if (typeof input.reason === 'string' && visualPathReasons.has(input.reason)) fields.reason = input.reason;
    if (input.channel === 'chat' || input.channel === 'voice') {
      fields.channel = input.channel;
    }
    if (typeof input.latencyMs === 'number' && Number.isFinite(input.latencyMs) &&
        input.latencyMs >= 0 && input.latencyMs <= 600_000) fields.latencyMs = input.latencyMs;
    if (typeof input.captionMs === 'number' && Number.isFinite(input.captionMs) &&
        input.captionMs >= 0 && input.captionMs <= 600_000) fields.captionMs = input.captionMs;
    return fields;
  }
  if (input.msg === 'chat.agent_session') {
    const fields: Record<string, unknown> = {};
    if (typeof input.sessionIdUsed === 'boolean') fields.sessionIdUsed = input.sessionIdUsed;
    if (['cold', 'warm', 'resume'].includes(String(input.sessionStartType))) {
      fields.sessionStartType = input.sessionStartType;
    }
    for (const key of ['platformMs', 'provisioningMs', 'containerMs', 'agentMs']) {
      const value = input[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 600_000) {
        fields[key] = value;
      }
    }
    if (typeof input.fallbackReason === 'string' && /^http_4\d{2}$/u.test(input.fallbackReason)) {
      fields.fallbackReason = input.fallbackReason;
    }
    return fields;
  }
  if (input.msg === 'decision.provider_unavailable') {
    return ['jev', 'microsoft'].includes(String(input.provider)) ? { provider: input.provider } : {};
  }
  if (input.msg === 'approval.interpreted') {
    const fields: Record<string, unknown> = {};
    if (typeof input.family === 'string' && approvalFamilies.has(input.family)) fields.family = input.family;
    if (typeof input.verdict === 'string' && approvalVerdicts.has(input.verdict)) fields.verdict = input.verdict;
    if (typeof input.path === 'string' && approvalPaths.has(input.path)) fields.path = input.path;
    return fields;
  }
  if (input.msg === 'foundry.json_completion_failed') {
    const fields: Record<string, unknown> = {};
    if (typeof input.reason === 'string' && foundryJsonCompletionReasons.has(input.reason)) fields.reason = input.reason;
    if (typeof input.statusCode === 'number' && Number.isInteger(input.statusCode) &&
        input.statusCode >= 100 && input.statusCode <= 599) fields.statusCode = input.statusCode;
    if (typeof input.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(input.model)) {
      fields.model = input.model;
    }
    return fields;
  }
  if (input.msg === 'tool.invalid_arguments') {
    const fields: Record<string, unknown> = {};
    if (typeof input.tool === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(input.tool)) fields.tool = input.tool;
    if (['additionalProperties', 'required', 'type', 'enum', 'const', 'minLength', 'maxLength',
      'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'pattern', 'format',
      'minItems', 'maxItems', 'uniqueItems', 'minProperties', 'maxProperties',
      'anyOf', 'oneOf', 'allOf', 'not', 'if', 'schema', 'json'].includes(String(input.keyword))) {
      fields.keyword = input.keyword;
    }
    if (typeof input.property === 'string' && /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/u.test(input.property)) {
      fields.property = input.property;
    }
    if (typeof input.instancePath === 'string' && input.instancePath.length <= 512 &&
        /^(?:\/(?:[A-Za-z_][A-Za-z0-9_-]{0,63}|\d{1,10}))*$/u.test(input.instancePath)) {
      fields.instancePath = input.instancePath;
    }
    return fields;
  }
  if (input.msg === 'tool.execution_failed') {
    const fields: Record<string, unknown> = {};
    if (typeof input.tool === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(input.tool)) fields.tool = input.tool;
    if (['stopped', 'timeout', 'dropped', 'not_sent', 'unexpected'].includes(String(input.failureClass))) {
      fields.failureClass = input.failureClass;
    }
    if (['read', 'action', 'unclassified'].includes(String(input.effect))) fields.effect = input.effect;
    // The error's own class as short tokens (a name and a code); never its message.
    for (const key of ['errorName', 'causeName']) {
      const value = input[key];
      if (typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(value)) fields[key] = value;
    }
    for (const key of ['errorCode', 'causeCode']) {
      const value = input[key];
      if (typeof value === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/u.test(value)) fields[key] = value;
    }
    return { ...fields, ...sqlErrorLogFields(input) };
  }
  if (input.msg === 'image_generation.failed') {
    const fields: Record<string, unknown> = {};
    const reasons = ['credential_unavailable', 'credential_missing', 'transport_failed', 'provider_http_error', 'empty_response', 'invalid_image_response', 'artifact_storage_failed'];
    if (typeof input.reason === 'string' && reasons.includes(input.reason)) fields.reason = input.reason;
    if (typeof input.status === 'number' &&
        Number.isInteger(input.status) && input.status >= 100 && input.status <= 599) fields.status = input.status;
    return fields;
  }
  if (input.msg === 'proactive.failed') {
    const fields: Record<string, unknown> = {};
    if (typeof input.runId === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu.test(input.runId)) {
      fields.runId = input.runId;
    }
    if (input.reason === 'internal_error') fields.reason = input.reason;
    // Where it failed, and the class of what was thrown (a code identifier such as `RequestError`), never its message.
    if (typeof input.stage === 'string' && proactiveFailureStages.has(input.stage)) fields.stage = input.stage;
    if (typeof input.errorClass === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(input.errorClass)) {
      fields.errorClass = input.errorClass;
    }
    return fields;
  }
  if (input.msg === 'proactive.todo_writer') {
    const fields: Record<string, unknown> = {};
    if (typeof input.runId === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu.test(input.runId)) {
      fields.runId = input.runId;
    }
    const reasons = new Set([
      'run_aborted', 'paused', 'todos_disabled', 'quiet_hours', 'todo_daily_cap', 'todo_run_cap',
      'settings_unavailable', 'receipt_read_failed', 'receipt_write_failed', 'invalid_text',
      'unsafe_text', 'duplicate', 'todo_file_missing', 'todo_file_ambiguous',
      'todo_file_unwritable', 'todo_file_too_large', 'vault_app_not_installed',
      'vault_write_failed', 'vault_conflict_exhausted', 'vault_unavailable',
      'todo_added', 'todo_recovered', 'todo_item_update_failed',
    ]);
    if (typeof input.reason === 'string' && reasons.has(input.reason)) fields.reason = input.reason;
    if (Array.isArray(input.itemIds)) {
      const itemIds = input.itemIds.filter((id): id is string => typeof id === 'string' &&
        /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu.test(id)).slice(0, 20);
      if (itemIds.length > 0) fields.itemIds = itemIds;
    }
    if (typeof input.count === 'number' && Number.isInteger(input.count) && input.count >= 0 && input.count <= 100) {
      fields.count = input.count;
    }
    if (typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) &&
        input.durationMs >= 0 && input.durationMs <= 180_000) fields.durationMs = input.durationMs;
    return fields;
  }
  if (input.msg === 'health.home_goal_unavailable') {
    const fields: Record<string, unknown> = {};
    if (input.goal === 'nutrition' || input.goal === 'training' || input.goal === 'sleep') fields.goal = input.goal;
    if (input.reason === 'failed' || input.reason === 'timeout') fields.reason = input.reason;
    return fields;
  }
  if (input.msg === 'daily.gym_log') {
    const fields: Record<string, unknown> = {};
    if (typeof input.reason === 'string' && ['vault_write_failed', 'aborted'].includes(input.reason)) fields.reason = input.reason;
    if (typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) &&
        input.durationMs >= 0 && input.durationMs <= 180_000) fields.durationMs = input.durationMs;
    return fields;
  }
  if (input.msg === 'proactive.reminder_plan') {
    const fields: Record<string, unknown> = {};
    if (input.runId === null ||
        (typeof input.runId === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu.test(input.runId))) {
      fields.runId = input.runId;
    }
    const reasons = new Set([
      'aborted', 'paused', 'todos_unavailable', 'planned', 'plan_cap', 'planner_failed',
      'vault_push_planner_unconfigured', 'vault_push_trigger_failed', 'vault_push_quiet_hours',
      'vault_push_paused', 'vault_push_todos_disabled', 'vault_push_todos_unavailable',
      'vault_push_plan_cap', 'vault_push_planned', 'vault_push_no_new_rows',
      'vault_push_timeout', 'vault_push_aborted', 'vault_push_failed',
    ]);
    if (typeof input.reason === 'string' && reasons.has(input.reason)) fields.reason = input.reason;
    if (typeof input.count === 'number' && Number.isInteger(input.count) && input.count >= 0 && input.count <= 100) {
      fields.count = input.count;
    }
    if (typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) &&
        input.durationMs >= 0 && input.durationMs <= 180_000) fields.durationMs = input.durationMs;
    return fields;
  }
  if (input.msg === 'budget_alert.checked') {
    const fields: Record<string, unknown> = {};
    if (typeof input.outcome === 'string' && (budgetCheckOutcomes as readonly string[]).includes(input.outcome)) fields.outcome = input.outcome;
    if (budgetCheckAttempts(input.attempts)) fields.attempts = input.attempts;
    return fields;
  }
  if (input.msg === 'proactive.billing') {
    const reasons = new Set([
      'daily_cost_retry', 'daily_cost_fallback', 'daily_cost_recovered',
      'daily_cost_exhausted', 'daily_cost_delivery', 'daily_cost_receipts',
    ]);
    const scopes = new Set(['subscription', 'group', 'token', 'delivery', 'receipts']);
    const failures = new Set<string>([...azureUsageFailures, 'delivery', 'receipts']);
    const kinds = new Set(['http', 'auth', 'transport', 'protocol', 'timeout', 'internal']);
    const fields: Record<string, unknown> = {};
    if (typeof input.reason === 'string' && reasons.has(input.reason)) fields.reason = input.reason;
    if (typeof input.scope === 'string' && scopes.has(input.scope)) fields.scope = input.scope;
    if (typeof input.failure === 'string' && failures.has(input.failure)) fields.failure = input.failure;
    if (typeof input.kind === 'string' && kinds.has(input.kind)) fields.kind = input.kind;
    if (input.retryScope === 'shared' || input.retryScope === 'entity') fields.retryScope = input.retryScope;
    if (typeof input.statusCode === 'number' && Number.isInteger(input.statusCode) &&
        input.statusCode >= 100 && input.statusCode <= 599) fields.statusCode = input.statusCode;
    if (typeof input.attempt === 'number' && Number.isInteger(input.attempt) &&
        input.attempt >= 1 && input.attempt <= 100) fields.attempt = input.attempt;
    if (typeof input.unsettled === 'number' && Number.isInteger(input.unsettled) &&
        input.unsettled >= 0 && input.unsettled <= 2) fields.unsettled = input.unsettled;
    for (const key of ['retryAfterMs', 'delayMs']) {
      const value = input[key];
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 86_400_000) {
        fields[key] = value;
      }
    }
    return fields;
  }
  if (input.msg === 'proactive.tibo_stream') {
    if (typeof input.state !== 'string' || !streamStates.has(input.state)) return {};
    const fields: Record<string, unknown> = { state: input.state };
    if (input.endpoint === 'stream' || input.endpoint === 'rules' || input.endpoint === 'recent') fields.endpoint = input.endpoint;
    if (input.refusal === 'connection' || input.refusal === 'request' || input.refusal === 'unknown') fields.refusal = input.refusal;
    if (input.state === 'checkpoint_error') {
      if (typeof input.cause === 'string' && streamCheckpointCauses.has(input.cause)) fields.cause = input.cause;
      Object.assign(fields, sqlErrorLogFields(input));
    }
    // Counts only (#2527): `stream_counts` and `closed` say what one connection received, line by line, never which post or rule,
    // which validated field a rejected post failed, by its fixed count name only, and how many posts fell back to ordinary text.
    for (const key of ['httpStatus', 'limit', 'remaining', 'reset', 'retryAfterMs', 'delayMs', 'gapMs', 'queries', 'returned', 'processed', 'matched',
      'rejected', 'dropped', 'openMs', 'keepalives', 'lines', 'unreadable', 'ignored', 'unknownRules', 'unmatched', 'duplicates', 'eligible', 'filtered',
      'noteFallback', ...tiboRejectionKeys]) {
      const value = input[key];
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) fields[key] = value;
    }
    return fields;
  }
  if (input.msg === 'proactive.reminder_tick' || input.msg === 'proactive.alert' || input.msg === 'proactive.events' ||
      input.msg === 'proactive.events_disabled' || input.msg === 'proactive.event_model_failed' ||
      input.msg === 'proactive.event_producer' || input.msg === 'proactive.event_source' || input.msg === 'pi.priority') {
    // Our own reason words, a source's name, counts and timings: never a reminder, an alert, an event, its summary, a source's text or a push endpoint.
    const fields: Record<string, unknown> = {};
    const token = /^[a-z][a-z0-9_.-]{0,63}$/u;
    if (typeof input.runId === 'string' && uuidShape.test(input.runId)) fields.runId = input.runId;
    if (typeof input.reason === 'string' && token.test(input.reason)) fields.reason = input.reason;
    if (input.msg === 'pi.priority' && typeof input.failure === 'string' && token.test(input.failure)) fields.failure = input.failure;
    if (input.msg === 'pi.priority' && typeof input.ratedHistory === 'number' && Number.isSafeInteger(input.ratedHistory) &&
        input.ratedHistory >= 0 && typeof input.model === 'number' && input.ratedHistory <= input.model) fields.ratedHistory = input.ratedHistory;
    if (typeof input.source === 'string' && token.test(input.source)) fields.source = input.source;
    if (input.stage === 'observe') fields.stage = input.stage;
    if (input.msg === 'proactive.event_producer' && input.reason === 'source_observe_failed') {
      if (input.sourceState === 'ok' || input.sourceState === 'unavailable') fields.sourceState = input.sourceState;
      if (typeof input.failure === 'string' && ['timeout', 'conflict', 'invalid', 'unavailable', 'redacted', 'sql', 'other'].includes(input.failure)) {
        fields.failure = input.failure;
      }
    }
    if (typeof input.sqlNumber === 'number' && Number.isInteger(input.sqlNumber) &&
        input.sqlNumber >= 0 && input.sqlNumber <= 65_535) fields.sqlNumber = input.sqlNumber;
    if (typeof input.classes === 'string' && input.classes.length <= 120 &&
        input.classes.split(',').every((value) => proactiveAlertClasses.has(value))) fields.classes = input.classes;
    for (const key of ['count', 'events', 'outreach', 'dropped', 'outputTokens',
      'policyVersion', 'waiting', 'closed', 'collapsed', 'held', 'model', 'fallback', 'deferred', 'wake', 'wait']) {
      const value = input[key];
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 100_000_000) fields[key] = value;
    }
    if (typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) &&
        input.durationMs >= 0 && input.durationMs <= 3_600_000) fields.durationMs = input.durationMs;
    return fields;
  }
  if (typeof input.msg === 'string' && ownerSessionEvents.has(input.msg)) {
    if (input.msg === 'owner_session.boot_revoke') {
      const fields: Record<string, unknown> = {};
      if (['revoked', 'table_missing', 'skipped', 'failed'].includes(String(input.outcome))) {
        fields.outcome = input.outcome;
      }
      if (typeof input.count === 'number' && Number.isSafeInteger(input.count) && input.count >= 0) {
        fields.count = input.count;
      }
      return fields;
    }
    // Audit events carry a reason category and an 8-character session id prefix, never a token, secret or hash.
    const fields: Record<string, unknown> = {};
    const smallCount = (value: unknown): value is number =>
      typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100;
    if (safeRequestId(input.reqId)) fields.reqId = input.reqId;
    if (typeof input.method === 'string' && /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/u.test(input.method)) {
      fields.method = input.method;
    }
    if (typeof input.route === 'string' && /^\/[\w/:-]{0,100}$/u.test(input.route)) fields.route = input.route;
    if (typeof input.reason === 'string' && ownerSessionReasons.has(input.reason)) fields.reason = input.reason;
    if (typeof input.sessionPrefix === 'string' && /^[\w-]{8}$/u.test(input.sessionPrefix)) {
      fields.sessionPrefix = input.sessionPrefix;
    }
    if (input.scope === 'current' || input.scope === 'all') fields.scope = input.scope;
    if (smallCount(input.count)) fields.count = input.count;
    if (smallCount(input.evicted)) fields.evicted = input.evicted;
    if (typeof input.statusCode === 'number' && Number.isInteger(input.statusCode) &&
        input.statusCode >= 100 && input.statusCode <= 599) fields.statusCode = input.statusCode;
    return fields;
  }
  if (input.msg === 'weather.phase') {
    // Step name, outcome, status, attempt, duration and provider host only: never a place, coordinate, query or provider text.
    const fields: Record<string, unknown> = {};
    if (typeof input.phase === 'string' && weatherPhases.has(input.phase)) fields.phase = input.phase;
    if (typeof input.outcome === 'string' && weatherOutcomes.has(input.outcome)) fields.outcome = input.outcome;
    if (Number.isInteger(input.status) && Number(input.status) >= 100 && Number(input.status) <= 599) fields.status = input.status;
    if (Number.isInteger(input.attempt) && Number(input.attempt) >= 1 && Number(input.attempt) <= 2) fields.attempt = input.attempt;
    if (typeof input.elapsedMs === 'number' && Number.isFinite(input.elapsedMs) && input.elapsedMs >= 0 && input.elapsedMs <= 600_000) {
      fields.elapsedMs = input.elapsedMs;
    }
    if (typeof input.host === 'string' && weatherHosts.has(input.host)) fields.host = input.host;
    return fields;
  }
  if (input.msg === 'home.briefing_read') {
    // Fixed words and timings of a slow or failed Home feed read, never what it read.
    const fields: Record<string, unknown> = {};
    if (input.outcome === 'slow' || input.outcome === 'failed' || input.outcome === 'timeout') fields.outcome = input.outcome;
    if (typeof input.stage === 'string' && /^(?:settings|briefing|situation|health)(?:\+(?:settings|briefing|situation|health))*$/u.test(input.stage)) {
      fields.stage = input.stage;
    }
    for (const key of ['durationMs', 'settingsMs', 'briefingMs', 'situationMs', 'healthMs']) {
      const value = input[key];
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 600_000) fields[key] = value;
    }
    return fields;
  }
  if (input.msg === 'home.generation') {
    // Fixed words and one amount: what the Home scheduler decided and why, never a prompt, item or evidence.
    const fields: Record<string, unknown> = {};
    const word = (value: unknown, allowed: readonly string[]) => typeof value === 'string' && allowed.includes(value);
    if (word(input.result, ['skipped', 'empty', 'published', 'superseded', 'failed', 'refused', 'lost_lease', 'error'])) fields.result = input.result;
    if (word(input.reason, [
      'unavailable', 'paused', 'idle', 'waiting_for_sources', 'model_unavailable', 'held', 'running', 'disabled', 'backoff',
      'daily_cap', 'paced', 'budget', 'ceiling', 'not_dispatched', 'dispatch_unknown', 'no_result', 'rejected', 'error', 'timeout',
      'internal', 'published', 'superseded', 'skipped', 'stale_before_dispatch', 'wake_running', 'not_staged', 'failed', 'cancelled',
      'owner_stopped',
    ])) fields.reason = input.reason;
    if (word(input.trigger, ['manual', 'never', 'scheduled', 'material'])) fields.trigger = input.trigger;
    if (typeof input.costDkk === 'number' && Number.isFinite(input.costDkk) && input.costDkk >= 0 && input.costDkk <= 1000) {
      fields.costDkk = input.costDkk;
    }
    return fields;
  }
  if (input.msg === 'pi.home_briefing_unavailable') {
    return input.stage === 'prepare' ? { stage: input.stage } : {};
  }
  if (input.msg === 'pi.home_briefing') {
    const fields: Record<string, unknown> = {};
    if (typeof input.activationId === 'string' && uuidShape.test(input.activationId)) fields.activationId = input.activationId;
    if (typeof input.outcome === 'string' && ['published', 'skipped', 'superseded', 'unavailable'].includes(input.outcome)) {
      fields.outcome = input.outcome;
    }
    return fields;
  }
  if (input.msg === 'pi.brain_tick' || input.msg === 'pi.brain_state' || input.msg === 'pi.brain' ||
      input.msg === 'pi.brain_run' || input.msg === 'pi.reflection') {
    // The brain's fixed words and numbers: never an event, its summary, a message to Dan, a tool argument, a provider message or the id of what it touched.
    const fields: Record<string, unknown> = {};
    const count = (value: unknown, max: number): value is number =>
      typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;
    const amount = (value: unknown, max: number): value is number =>
      typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max;
    if (input.msg === 'pi.brain_tick') {
      if (typeof input.outcome === 'string' && piBrainTickOutcomes.has(input.outcome)) fields.outcome = input.outcome;
      if (count(input.queued, 1_000_000)) fields.queued = input.queued;
      if (count(input.wakesToday, 10_000)) fields.wakesToday = input.wakesToday;
      if (count(input.nextDueInSec, 7 * 86_400)) fields.nextDueInSec = input.nextDueInSec;
      if (amount(input.spendMonthDkk, 1_000_000)) fields.spendMonthDkk = input.spendMonthDkk;
      for (const key of ['spendTodayDkk', 'allowanceTodayDkk']) if (amount(input[key], 1_000_000)) fields[key] = input[key];
      if (typeof input.refusedBy === 'string' && piWakeRefusals.has(input.refusedBy)) fields.refusedBy = input.refusedBy;
    } else if (input.msg === 'pi.reflection') {
      if (['completed', 'held', 'failed'].includes(String(input.outcome))) fields.outcome = input.outcome;
      if (input.outcome === 'failed' && reflectionFailureReasons.has(String(input.reason))) fields.reason = input.reason;
      if (['paused', 'quiet_hours', 'spaced', 'daily_cap', 'policy_changed', 'budget_exhausted',
        'spend_record_failed'].includes(String(input.reason))) fields.reason = input.reason;
      if (count(input.messages, 20)) fields.messages = input.messages;
      if (count(input.memoriesSaved, 5)) fields.memoriesSaved = input.memoriesSaved;
      if (typeof input.profileChanged === 'boolean') fields.profileChanged = input.profileChanged;
      if ((vaultMapOutcomes as ReadonlySet<unknown>).has(input.vaultMap)) fields.vaultMap = input.vaultMap;
    } else if (input.msg === 'pi.brain_state') {
      for (const key of ['enabled', 'paused']) if (typeof input[key] === 'boolean') fields[key] = input[key];
      if (input.reason === 'unreadable') fields.reason = input.reason;
    } else if (input.msg === 'pi.brain') {
      if (typeof input.reason === 'string' && piBrainReasons.has(input.reason)) fields.reason = input.reason;
      if (input.trigger === 'scheduled' || input.trigger === 'catchup' || input.trigger === 'manual') fields.trigger = input.trigger;
      for (const key of ['events', 'sent', 'tools', 'pending', 'mail', 'needs', 'derived', 'retried']) if (count(input[key], 1_000_000)) fields[key] = input[key];
      if (count(input.actions, 10_000)) fields.actions = input.actions;
      if (typeof input.notification === 'string' && piBrainNotificationStates.has(input.notification)) fields.notification = input.notification;
      if (amount(input.costDkk, 1_000)) fields.costDkk = input.costDkk;
      if (typeof input.holdCode === 'string' && piOutreachRefusalCodes.has(input.holdCode)) fields.holdCode = input.holdCode;
      if (typeof input.bypassReason === 'string' && piUrgentBypassReasons.has(input.bypassReason)) fields.bypassReason = input.bypassReason;
    } else {
      if (['ok', 'failed', 'cancelled', 'timeout'].includes(String(input.outcome))) fields.outcome = input.outcome;
      // Wake diagnostics stay in telemetry. They never enter the historical logs tool.
      if (!historical) {
        if (input.msg === 'pi.brain_run' && typeof input.feedbackContext === 'string' &&
            ['useful', 'wrong', 'none', 'unavailable'].includes(input.feedbackContext)) {
          fields.feedbackContext = input.feedbackContext;
          if (typeof input.feedbackSources === 'string' && input.feedbackSources.length <= 120 &&
              input.feedbackSources.split(',').every(source => sourceIds.some(id => id === source))) {
            fields.feedbackSources = input.feedbackSources;
          }
          for (const key of ['feedbackRead', 'feedbackShown']) if (count(input[key], 10_000)) fields[key] = input[key];
        }
        if (typeof input.stage === 'string' && piBrainStages.has(input.stage)) fields.stage = input.stage;
        if (isBrainFailureDetail(input.errorDetail)) fields.errorDetail = input.errorDetail;
        for (const key of ['headersReceived', 'sawModelActivity', 'cancelConfirmed']) if (typeof input[key] === 'boolean') fields[key] = input[key];
        if (count(input.firstEventMs, 3_600_000)) fields.firstEventMs = input.firstEventMs;
        for (const key of ['mcpRequests', 'mcpCompleted']) if (count(input[key], 10_000)) fields[key] = input[key];
        if (count(input.round, 32)) fields.round = input.round;
        if (count(input.attempt, 3)) fields.attempt = input.attempt;
      }
      for (const key of ['firstTextMs', 'totalMs']) if (amount(input[key], 3_600_000)) fields[key] = input[key];
      for (const key of ['inputTokens', 'cachedTokens', 'outputTokens']) if (count(input[key], 100_000_000)) fields[key] = input[key];
      for (const key of ['tools', 'staleSourceCount', 'actionCount', 'pushCount']) if (count(input[key], 10_000)) fields[key] = input[key];
      if (count(input.stateRevision, Number.MAX_SAFE_INTEGER)) fields.stateRevision = input.stateRevision;
      if (typeof input.estimated === 'boolean') fields.estimated = input.estimated;
      if (amount(input.costDkk, 1_000)) fields.costDkk = input.costDkk;
      if (typeof input.holdCode === 'string' && piOutreachRefusalCodes.has(input.holdCode)) fields.holdCode = input.holdCode;
      // Every refusal of the wake in order: known codes only, so nothing a model wrote can pass.
      if (typeof input.refusalCodes === 'string') {
        const codes = input.refusalCodes.split(',');
        if (codes.length <= 16 && codes.every(code => piOutreachRefusalCodes.has(code))) fields.refusalCodes = input.refusalCodes;
      }
      if (typeof input.activationId === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu.test(input.activationId)) {
        fields.activationId = input.activationId;
      }
      if (['chat', 'voice', 'scheduled', 'event'].includes(String(input.activationType))) fields.activationType = input.activationType;
      if (typeof input.activationSource === 'string' && /^[a-z][a-z0-9_.-]{0,63}$/u.test(input.activationSource)) {
        fields.activationSource = input.activationSource;
      }
      if (typeof input.configuredModel === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(input.configuredModel)) {
        fields.configuredModel = input.configuredModel;
      }
      if (typeof input.configuredEffort === 'string' &&
          (reasoningEfforts as readonly string[]).includes(input.configuredEffort)) {
        fields.configuredEffort = input.configuredEffort;
      }
      // The model the service reports it served, which only a background wake knows.
      if (!historical && typeof input.servedModel === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(input.servedModel)) {
        fields.servedModel = input.servedModel;
      }
    }
    return fields;
  }
  if (input.msg === 'pi.turn_record_failed' || input.msg === 'pi.usage_record_failed' ||
      input.msg === 'pi.situation_stale_failed' || input.msg === 'pi.watches') {
    // A write or refresh that failed and what it was for: the kind of turn, the wake's id or a fixed reason. Never the turn, its text or its cost.
    const fields: Record<string, unknown> = {};
    if (typeof input.kind === 'string' && piTurnKinds.has(input.kind) &&
        (input.msg === 'pi.turn_record_failed' || input.msg === 'pi.usage_record_failed')) fields.kind = input.kind;
    if (input.msg === 'pi.situation_stale_failed' && typeof input.activationId === 'string' && uuidShape.test(input.activationId)) {
      fields.activationId = input.activationId;
    }
    if (input.msg === 'pi.watches' && (input.reason === 'watch_index_refresh_failed' || input.reason === 'picture_unreadable')) fields.reason = input.reason;
    return fields;
  }
  if (input.msg === 'pi.unbacked_action_claim') {
    const fields: Record<string, unknown> = {};
    if (input.surface === 'message_dan' || input.surface === 'morning_checkin') fields.surface = input.surface;
    if (typeof input.noteAppended === 'boolean') fields.noteAppended = input.noteAppended;
    return fields;
  }
  if (input.msg === 'pi.conversation_cleanup_failed') {
    return {
      ...(input.kind === 'brain' || input.kind === 'smoke' || input.kind === 'briefing' ? { kind: input.kind } : {}),
      ...(input.reason === 'timeout' || input.reason === 'request_failed' ? { reason: input.reason } : {}),
    };
  }
  if (input.msg === 'pi.harness_item') {
    // The shape of an item the harness sent: lowercase tokens, booleans and numbers only, and for a function call or approval request its owner (native or client-owned), the deciding rule and the argument key names. Never argument values, output, ids, URLs or free text.
    const fields: Record<string, unknown> = {};
    const token = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9_.-]{1,64}$/u.test(value);
    if (input.trigger === 'rejected_item' || input.trigger === 'unknown_item' || input.trigger === 'harness_call') fields.trigger = input.trigger;
    if (typeof input.classification === 'string' && piHarnessCallClasses.has(input.classification)) fields.classification = input.classification;
    if (typeof input.rule === 'string' && piHarnessCallRules.has(input.rule)) fields.rule = input.rule;
    if (typeof input.outcome === 'string' && piClientToolOutcomes.has(input.outcome)) fields.outcome = input.outcome;
    if (Number.isInteger(input.round) && Number(input.round) >= 1 && Number(input.round) <= 8) fields.round = input.round;
    if (Array.isArray(input.argumentKeys)) {
      fields.argumentKeys = input.argumentKeys
        .filter((key): key is string => typeof key === 'string' && /^[a-z0-9_.-]{1,32}$/u.test(key)).slice(0, 12);
    }
    for (const key of ['itemType', 'name', 'serverLabel', 'itemStatus']) if (token(input[key])) fields[key] = input[key];
    for (const key of ['hasCallId', 'hasId', 'sawText', 'sawTool', 'sawOutput', 'previousCancelled']) {
      if (typeof input[key] === 'boolean') fields[key] = input[key];
    }
    if (Number.isInteger(input.attempt) && Number(input.attempt) >= 1 && Number(input.attempt) <= 3) fields.attempt = input.attempt;
    if (Number.isInteger(input.argumentsLength) && Number(input.argumentsLength) >= 0 && Number(input.argumentsLength) <= 100_000_000) {
      fields.argumentsLength = input.argumentsLength;
    }
    for (const key of ['elapsedMs', 'firstEventMs']) {
      const value = input[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 600_000) fields[key] = value;
    }
    for (const key of ['eventTypes', 'itemTypes']) {
      if (Array.isArray(input[key])) fields[key] = input[key].filter(token).slice(0, 25);
    }
    return fields;
  }
  if (input.msg === 'pi.mcp_tool') {
    // One finished MCP door call: the tool's name, how it ended, how long it took, how big the answer was, the channel and
    // provider, an 8-hex hash of the turn reference, whether the request was a replay or an identical action repeated, whether
    // replays could be recognised, and the names (never the values) of the request's `_meta` keys.
    // Never arguments, result text, `_meta` values or the reference itself.
    const fields: Record<string, unknown> = {};
    if (typeof input.tool === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(input.tool)) fields.tool = input.tool;
    if (typeof input.outcome === 'string' && piMcpOutcomes.has(input.outcome)) fields.outcome = input.outcome;
    if (typeof input.channel === 'string' && piMcpChannels.has(input.channel)) fields.channel = input.channel;
    if (typeof input.provider === 'string' && piMcpProviders.has(input.provider)) fields.provider = input.provider;
    if (typeof input.replayCheck === 'string' && piMcpReplayChecks.has(input.replayCheck)) fields.replayCheck = input.replayCheck;
    if (Array.isArray(input.metaKeys)) {
      const metaKeys = input.metaKeys
        .filter((key): key is string => typeof key === 'string' && /^[A-Za-z0-9_.:/-]{1,64}$/u.test(key)).slice(0, 12);
      if (metaKeys.length > 0) fields.metaKeys = metaKeys;
    }
    if (typeof input.turnHash === 'string' && /^[0-9a-f]{8}$/u.test(input.turnHash)) fields.turnHash = input.turnHash;
    if (typeof input.elapsedMs === 'number' && Number.isFinite(input.elapsedMs) && input.elapsedMs >= 0 && input.elapsedMs <= 600_000) {
      fields.elapsedMs = input.elapsedMs;
    }
    if (Number.isSafeInteger(input.resultBytes) && Number(input.resultBytes) >= 0 && Number(input.resultBytes) <= 100_000_000) {
      fields.resultBytes = input.resultBytes;
    }
    for (const key of ['truncated', 'duplicate', 'sameArgsRepeat']) if (typeof input[key] === 'boolean') fields[key] = input[key];
    return fields;
  }
  if (input.msg === 'pi.stream_cancelled') {
    const fields: Record<string, unknown> = {};
    if (isBackendRequestId(input.reqId)) fields.reqId = input.reqId;
    if (Number.isInteger(input.round) && Number(input.round) >= 1 && Number(input.round) <= 8) fields.round = input.round;
    if (Number.isInteger(input.attempt) && Number(input.attempt) >= 1 && Number(input.attempt) <= 3) fields.attempt = input.attempt;
    return fields;
  }
  if (input.msg === 'pi.stream_failed' || input.msg === 'pi.stream_retry' ||
      input.msg === 'pi.mcp_list_failed' || input.msg === 'pi.mcp_call_failed' || input.msg === 'pi.smoke_failed') {
    // Fixed summaries, short labels and numbers only: never raw provider text.
    const fields: Record<string, unknown> = {};
    if (isBackendRequestId(input.reqId)) fields.reqId = input.reqId;
    if (typeof input.reason === 'string' && piStreamReasons.has(input.reason)) fields.reason = input.reason;
    if (typeof input.event === 'string' && piStreamEvents.has(input.event)) fields.event = input.event;
    if (typeof input.code === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/u.test(input.code)) fields.code = input.code;
    for (const key of ['server', 'tool']) {
      const value = input[key];
      if (typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/u.test(value)) fields[key] = value;
    }
    if (Number.isInteger(input.status) && Number(input.status) >= 100 && Number(input.status) <= 599) fields.status = input.status;
    if (Number.isInteger(input.attempt) && Number(input.attempt) >= 1 && Number(input.attempt) <= 3) fields.attempt = input.attempt;
    if (input.msg === 'pi.stream_failed' || input.msg === 'pi.stream_retry') {
      if (Number.isInteger(input.round) && Number(input.round) >= 1 && Number(input.round) <= 8) fields.round = input.round;
      if (typeof input.providerMessage === 'string' && safeRateLimitMessages.has(input.providerMessage)) {
        fields.providerMessage = input.providerMessage;
      }
      for (const key of ['retryAfterMs', 'delayMs']) {
        if (Number.isSafeInteger(input[key]) && Number(input[key]) >= 0) fields[key] = input[key];
      }
    }
    for (const key of ['elapsedMs', 'firstEventMs']) {
      const value = input[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 600_000) fields[key] = value;
    }
    for (const key of ['sawText', 'sawTool', 'sawOutput', 'previousCancelled']) {
      if (typeof input[key] === 'boolean') fields[key] = input[key];
    }
    return fields;
  }
  if (input.msg === 'tool.audit_failed') {
    // A tool ran and its audit row was lost: which tool and how it ended, and the kind of error, never the error's text.
    const fields: Record<string, unknown> = {};
    if (typeof input.tool === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(input.tool)) fields.tool = input.tool;
    if (['ok', 'refused', 'error'].includes(String(input.outcome))) fields.outcome = input.outcome;
    if (typeof input.kind === 'string' && errorKinds.has(input.kind)) fields.kind = input.kind;
    return fields;
  }
  if (input.msg === 'pi.settings_updated' || input.msg === 'pi.settings_synced' || input.msg === 'pi.settings_sync_failed') {
    const fields: Record<string, unknown> = {};
    if (typeof input.agent === 'string' && foundryAgentIdPattern.test(input.agent)) fields.agent = input.agent;
    if (input.msg === 'pi.settings_sync_failed') {
      if (typeof input.reason === 'string' &&
          (piSettingsSyncFailureReasons as readonly string[]).includes(input.reason)) {
        fields.reason = input.reason;
      }
      return fields;
    }
    if (input.msg === 'pi.settings_updated' && typeof input.previousVersion === 'string' &&
        foundryAgentIdPattern.test(input.previousVersion)) {
      fields.previousVersion = input.previousVersion;
    }
    if (typeof input.version === 'string' && foundryAgentIdPattern.test(input.version)) fields.version = input.version;
    if (typeof input.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(input.model)) fields.model = input.model;
    if (typeof input.reasoningEffort === 'string' &&
        (reasoningEfforts as readonly string[]).includes(input.reasoningEffort)) {
      fields.reasoningEffort = input.reasoningEffort;
    }
    return fields;
  }
  if (typeof input.msg === 'string' && failureEvents.has(input.msg)) {
    const fields: Record<string, unknown> = {};
    if (isBackendRequestId(input.reqId)) fields.reqId = input.reqId;
    if (typeof input.kind === 'string' && errorKinds.has(input.kind)) fields.kind = input.kind;
    if (typeof input.statusCode === 'number' && Number.isInteger(input.statusCode) &&
        input.statusCode >= 100 && input.statusCode <= 599) fields.statusCode = input.statusCode;
    if (input.msg === 'budget_alert.check_failed' && typeof input.reason === 'string' &&
        (budgetCheckFailures as readonly string[]).includes(input.reason)) fields.reason = input.reason;
    if (input.msg === 'budget_alert.check_failed' && budgetCheckAttempts(input.attempts)) fields.attempts = input.attempts;
    if (input.msg === 'usage.live_unavailable' && typeof input.failure === 'string' && /^[A-Za-z0-9_]{1,60}$/u.test(input.failure)) {
      fields.failure = input.failure; // The error class of the failed Live read, never its message.
    }
    if (input.msg === 'usage.billing_refresh_failed') {
      // Which Usage part failed, the period, the Azure step (#2546) and whether the owner still saw the last answer.
      if (['bill', 'budget', 'github', 'subscription', 'detail', 'previous', 'cache', 'forecast', 'budget_actual'].includes(String(input.part))) fields.part = input.part;
      if ((azureUsagePeriods as readonly unknown[]).includes(input.period)) fields.period = input.period;
      if ((azureUsageFailures as readonly unknown[]).includes(input.reason)) fields.reason = input.reason;
      if (input.served === 'stale' || input.served === 'none') fields.served = input.served;
    }
    if (input.msg === 'request.failed' && typeof input.route === 'string' &&
        /^\/[\w/:-]{0,100}$/u.test(input.route)) fields.route = input.route;
    if (input.msg === 'factory.release_evidence_unavailable' && (input.stage === 'jobs' || input.stage === 'contents')) {
      fields.stage = input.stage;
    }
    return fields;
  }
  const fields: Record<string, unknown> = {};
  if (typeof input.reqId === 'string' && /^[\da-f-]{36}$/i.test(input.reqId)) fields.reqId = input.reqId;
  if (typeof input.method === 'string' && /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(input.method)) fields.method = input.method;
  if (typeof input.route === 'string' && /^\/[\w/:-]{0,100}$/.test(input.route)) fields.route = input.route;
  if (typeof input.reason === 'string' && authDenialReasons.has(input.reason)) fields.reason = input.reason;
  if (input.msg === 'reflex.decision') {
    if (['chat', 'voice-partial', 'voice-final'].includes(String(input.source))) fields.source = input.source;
    if (['action', 'question', 'other'].includes(String(input.intent))) fields.intent = input.intent;
    if (['jev', 'microsoft'].includes(String(input.provider))) fields.provider = input.provider;
    if (['<0.5', '0.5–0.8', '>0.8'].includes(String(input.confidence))) fields.confidence = input.confidence;
    for (const key of ['addressed', 'completeCommand', 'executed', 'replyReady']) {
      if (typeof input[key] === 'boolean') fields[key] = input[key];
    }
    for (const key of ['decisionMs', 'actionMs']) {
      const value = input[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 600_000) fields[key] = value;
    }
    for (const key of ['appIntent', 'appIndependent', 'appTogether', 'appOnly', 'appCount', 'appLiteral']) {
      if (appGateBands.has(String(input[key]))) fields[key] = input[key];
    }
    for (const key of ['appsCounted', 'appsNamed', 'appsUnsure', 'appsSplit', 'appsHeld', 'appSteps']) {
      const value = input[key];
      if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255) fields[key] = value;
    }
    if (typeof input.tool === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(input.tool)) fields.tool = input.tool;
    if (typeof input.reason === 'string' &&
        (reflexReasons.has(input.reason) || /^http_[1-5]\d{2}$/u.test(input.reason))) {
      fields.reason = input.reason;
    }
    if (typeof input.terminalStatus === 'string' && windowsCommandTerminalStatuses.has(input.terminalStatus)) {
      fields.terminalStatus = input.terminalStatus;
    }
    if (typeof input.latencyMs === 'number' && Number.isFinite(input.latencyMs) &&
        input.latencyMs >= 0 && input.latencyMs <= 600_000) fields.latencyMs = input.latencyMs;
  }
  if (input.msg === 'app.open_step') {
    if (typeof input.step === 'number' && Number.isInteger(input.step) && input.step >= 1 && input.step <= 255) {
      fields.step = input.step;
    }
    if (['dispatched', 'opened', 'refused', 'unknown', 'blocked'].includes(String(input.state))) fields.state = input.state;
    if (typeof input.ms === 'number' && Number.isFinite(input.ms) && input.ms >= 0 && input.ms <= 600_000) fields.ms = input.ms;
  }
  if (input.msg === 'app.literal_write') {
    if (input.batched === true) fields.batched = true;
    if (input.state === 'selected' || input.state === 'unselected') fields.state = input.state;
    if (typeof input.ms === 'number' && Number.isFinite(input.ms) && input.ms >= 0 && input.ms <= 600_000) fields.ms = input.ms;
  }
  if (input.msg === 'voice.ask_dispatch') {
    if (input.route === 'direct' || input.route === 'pi') fields.route = input.route;
    if (typeof input.handedOff === 'boolean') fields.handedOff = input.handedOff;
    for (const key of ['queuedMs', 'prepareMs', 'captureWaitMs', 'proactiveWaitMs', 'historyWaitMs', 'decisionWaitMs', 'directActionMs']) {
      const value = input[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 600_000) fields[key] = value;
    }
  }
  for (const key of ['statusCode', 'responseTime', 'port']) {
    if (typeof input[key] === 'number' && Number.isFinite(input[key])) fields[key] = input[key];
  }
  if (input.msg === 'credentials.codex_renewal') {
    if (['skipped', 'fresh', 'renewed', 'failed', 'uncertain'].includes(String(input.outcome))) {
      fields.outcome = input.outcome;
    }
    if (['http', 'auth', 'timeout', 'aborted', 'transport', 'protocol', 'internal'].includes(String(input.kind))) {
      fields.kind = input.kind;
    }
    if (!Number.isInteger(input.statusCode) || Number(input.statusCode) < 100 || Number(input.statusCode) > 599) {
      delete fields.statusCode;
    }
  }
  if (input.msg === 'dispatcher.start_failed') {
    if (typeof input.taskId === 'string' && /^[1-9]\d{0,18}$/.test(input.taskId)) fields.taskId = input.taskId;
    if (['credential_unavailable', 'session_persistence_failed', 'foundry_start_rejected',
      'foundry_start_failed', 'recovery_start_failed'].includes(String(input.reason))) {
      fields.reason = input.reason;
    }
  }
  if (input.msg === 'chat.latency') {
    if (typeof input.phase === 'string' && chatLatencyPhases.has(input.phase)) fields.phase = input.phase;
    if (typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) &&
        input.durationMs >= 0 && input.durationMs <= 600_000) {
      fields.durationMs = input.durationMs;
    }
  }
  if (input.msg === 'memory.embedding') {
    if (typeof input.outcome === 'string' && ['ok', 'fallback', 'cancelled'].includes(input.outcome)) {
      fields.outcome = input.outcome;
    }
    if (typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) &&
        input.durationMs >= 0 && input.durationMs <= 600_000) {
      fields.durationMs = input.durationMs;
    }
    if (Number.isSafeInteger(input.inputTokens) && Number(input.inputTokens) >= 0 &&
        Number(input.inputTokens) <= 1_000_000) {
      fields.inputTokens = input.inputTokens;
    }
    if (Number.isSafeInteger(input.httpStatus) && Number(input.httpStatus) >= 100 &&
        Number(input.httpStatus) <= 599) {
      fields.httpStatus = input.httpStatus;
    }
  }
  if (input.msg === 'vault.index') {
    if (input.reason === 'embedding_lookup_failed') fields.reason = input.reason;
    if (['ok', 'error', 'refused'].includes(String(input.outcome))) fields.outcome = input.outcome;
    for (const key of ['added', 'changed', 'removed']) {
      const value = input[key];
      if (Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 10_000) fields[key] = value;
    }
    if (Array.isArray(input.folders)) {
      fields.folders = [...new Set(input.folders.map((folder) =>
        ['People', 'Work', 'Personal', 'General'].includes(String(folder))
          ? String(folder) : 'other'))].slice(0, 5);
    }
  }
  if (input.msg === 'vault.title_backfill' && input.outcome === 'error') {
    fields.outcome = input.outcome;
    const failed = input.failed;
    if (typeof failed === 'number' && Number.isInteger(failed) && failed >= 0 && failed <= 50) fields.failed = failed;
  }
  if (input.msg === 'vault.write') {
    if (input.reason === 'unmatched_legacy_task' || input.reason === 'notice_failed') fields.reason = input.reason;
    if (['ok', 'error', 'refused'].includes(String(input.outcome))) fields.outcome = input.outcome;
    fields.folder = ['People', 'Work', 'Personal', 'General'].includes(String(input.folder))
      ? input.folder : 'other';
  }
  if (input.msg === 'inbox.write') {
    if (['create', 'replace', 'close'].includes(String(input.action))) fields.action = input.action;
    if (['ok', 'existing', 'conflict', 'error'].includes(String(input.outcome))) fields.outcome = input.outcome;
  }
  if (input.msg === 'inbox.nudge') {
    if (['nudged', 'quiet', 'nothing_to_review', 'model_unavailable', 'invalid_model_output', 'inbox_unavailable', 'trail_failed',
      'disabled', 'daily_ceiling', 'budget_exhausted', 'spend_not_recorded', 'audit_captured', 'audit_quiet'].includes(String(input.outcome))) fields.outcome = input.outcome;
  }
  if (input.msg === 'inbox.triage') {
    if (['model', 'raw'].includes(String(input.outcome))) fields.outcome = input.outcome;
  }
  if (input.msg === 'inbox.tool') {
    if (['inbox_capture', 'inbox_items', 'inbox_close'].includes(String(input.tool))) fields.tool = input.tool;
    if (input.outcome === 'error') fields.outcome = input.outcome;
  }
  if (input.msg === 'health.meal_estimate') {
    // Outcome, deployment name and token counts: never the image, the model's answer or the estimated values.
    if (['estimated', 'could_not_estimate', 'unavailable'].includes(String(input.outcome))) fields.outcome = input.outcome;
    if (typeof input.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(input.model)) fields.model = input.model;
    for (const key of ['inputTokens', 'outputTokens']) {
      if (Number.isSafeInteger(input[key]) && Number(input[key]) >= 0 && Number(input[key]) <= 10_000_000) fields[key] = input[key];
    }
  }
  if (input.msg === 'vision.watch') {
    if (input.source === 'screen' || input.source === 'camera') fields.source = input.source;
    for (const key of ['noteworthy', 'spoke']) {
      if (typeof input[key] === 'boolean') fields[key] = input[key];
    }
    for (const key of ['latencyMs', 'cost']) {
      if (typeof input[key] === 'number' && Number.isFinite(input[key]) && input[key] >= 0) fields[key] = input[key];
    }
  }
  if (input.msg === 'pc_act.step') {
    if (Number.isSafeInteger(input.step) && Number(input.step) >= 1 && Number(input.step) <= 20) {
      fields.step = input.step;
    }
    if (['click', 'type', 'scroll_up', 'scroll_down', 'wait', 'done', 'blocked']
      .includes(String(input.action))) fields.action = input.action;
    if (['completed', 'refused', 'error'].includes(String(input.outcome))) fields.outcome = input.outcome;
    if (['intent_unsure', 'intent_none', 'name_conflict', 'name_missing', 'plan_mismatch']
      .includes(String(input.reason))) fields.reason = input.reason;
  }
  if (input.msg === 'pc_act.document_stop') {
    if (['cancelled', 'write_unconfirmed', 'window_changed', 'pc_refused', 'before_decision', 'decision_unavailable',
      'low_confidence', 'declined', 'done_without_input', 'no_control', 'decision_rejected']
      .includes(String(input.reason))) fields.reason = input.reason;
    if (['click', 'type', 'type_focused', 'keys', 'scroll_up', 'scroll_down', 'wait', 'done', 'blocked']
      .includes(String(input.action))) fields.action = input.action;
    if (typeof input.confidence === 'number' && input.confidence >= 0 && input.confidence <= 1) {
      fields.confidence = Math.round(input.confidence * 100) / 100;
    }
    for (const [key, max] of [['controls', 200], ['quotedValues', 8]] as const) {
      if (Number.isSafeInteger(input[key]) && Number(input[key]) >= 0 && Number(input[key]) <= max) {
        fields[key] = input[key];
      }
    }
    for (const key of ['newDocument', 'multiline']) {
      if (typeof input[key] === 'boolean') fields[key] = input[key];
    }
  }
  if (input.msg === 'browser_do.opened_unverified' || input.msg === 'browser_do.open_receipt') {
    if (input.msg === 'browser_do.opened_unverified' &&
        (input.reason === 'decision_unavailable' || input.reason === 'fast_path_stopped')) {
      fields.reason = input.reason;
    }
    if (input.msg === 'browser_do.open_receipt' && ['unconfirmed', 'mismatched'].includes(String(input.receipt))) {
      fields.receipt = input.receipt;
    }
    if (typeof input.surface === 'string' && browserSurfaces.has(input.surface)) fields.surface = input.surface;
  }
  if (input.msg === 'browser_do.fast_open') {
    if (typeof input.surface === 'string' && browserSurfaces.has(input.surface)) fields.surface = input.surface;
    for (const key of ['openMs', 'readMs']) {
      const value = input[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 600_000) fields[key] = value;
    }
  }
  if (input.msg === 'browser_do.verification_failed') {
    if (typeof input.reason === 'string' && browserVerificationReasons.has(input.reason)) fields.reason = input.reason;
    if (Number.isInteger(input.statusCode) && Number(input.statusCode) >= 100 && Number(input.statusCode) <= 599) {
      fields.statusCode = input.statusCode;
    } else {
      delete fields.statusCode;
    }
    if (typeof input.errorClass === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(input.errorClass)) {
      fields.errorClass = input.errorClass;
    }
    if (typeof input.model === 'string' && /^[A-Za-z0-9._:-]{1,80}$/u.test(input.model)) {
      fields.model = input.model;
    }
    if (typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) &&
        input.durationMs >= 0 && input.durationMs <= 600_000) {
      fields.durationMs = input.durationMs;
    }
    if (Number.isSafeInteger(input.step) && Number(input.step) >= 1 && Number(input.step) <= 20) {
      fields.step = input.step;
    }
    if (typeof input.surface === 'string' && browserSurfaces.has(input.surface)) fields.surface = input.surface;
  }
  if (input.msg === 'pi.turn' || input.msg === 'voice.pi_turn' || input.msg === 'voice.fast_path_turn' ||
      input.msg === 'chat.fast_path_turn') {
    if (input.channel === 'chat' || input.channel === 'voice') fields.channel = input.channel;
    if (['ok', 'failed', 'cancelled', 'timeout', 'superseded'].includes(String(input.outcome))) fields.outcome = input.outcome;
    if ((input.msg === 'voice.fast_path_turn' || input.msg === 'chat.fast_path_turn') &&
        typeof input.terminalStatus === 'string' && windowsCommandTerminalStatuses.has(input.terminalStatus)) {
      fields.terminalStatus = input.terminalStatus;
    }
    if (typeof input.estimated === 'boolean') fields.estimated = input.estimated;
    for (const key of ['firstTextMs', 'totalMs', 'transcriptToFirstTextMs', 'transcriptToDoneMs', 'transcriptToSpeakMs',
      'inputTokens', 'cachedTokens', 'outputTokens']) {
      const value = input[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100_000_000) fields[key] = value;
    }
    if (typeof input.costDkk === 'number' && Number.isFinite(input.costDkk) && input.costDkk >= 0 && input.costDkk <= 1_000) {
      fields.costDkk = input.costDkk;
    }
    if (typeof input.acknowledged === 'boolean') fields.acknowledged = input.acknowledged;
    if (input.msg === 'voice.pi_turn' && input.transport === 'live') fields.transport = input.transport;
    if (input.msg === 'voice.pi_turn' && (input.windowsBinding === 'authenticated' || input.windowsBinding === 'origin_only')) {
      fields.windowsBinding = input.windowsBinding;
    }
    // A failed outcome that still told a verified read from its own result; only the flag is kept, never the words.
    if (input.msg === 'voice.pi_turn' && input.answeredFromResult === true) fields.answeredFromResult = true;
    if (input.budgetRead === 'unavailable') fields.budgetRead = input.budgetRead;
    if (Number.isSafeInteger(input.toolCount) && Number(input.toolCount) >= 0 && Number(input.toolCount) <= 10_000) fields.toolCount = input.toolCount;
    if (input.msg === 'pi.turn') {
      if (input.channel === 'voice' || input.channel === 'chat') {
        if (input.memoryStatus === 'matched' || input.memoryStatus === 'empty' || input.memoryStatus === 'unavailable' ||
            input.memoryStatus === 'skipped') fields.memoryStatus = input.memoryStatus;
        if (typeof input.memoryMatches === 'number' && Number.isInteger(input.memoryMatches) && input.memoryMatches >= 0 &&
            input.memoryMatches <= 4) fields.memoryMatches = input.memoryMatches;
        if (typeof input.memoryUsageOverlap === 'boolean') fields.memoryUsageOverlap = input.memoryUsageOverlap;
        for (const key of ['admittedMs', 'budgetReadyMs', 'conversationReadyMs', 'memoryReadyMs', 'contextReadyMs', 'activationReadyMs',
          'firstSendMs', 'firstStreamEventMs', 'firstToolItemMs', 'firstAnswerTextMs', 'responseDoneMs', 'settledMs']) {
          const value = input[key];
          if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 600_000) fields[key] = value;
        }
        if (input.channel === 'voice' && typeof input.turnHash === 'string' && /^[0-9a-f]{8}$/u.test(input.turnHash)) fields.turnHash = input.turnHash;
      }
      if (Number.isInteger(input.rounds) && Number(input.rounds) >= 1 && Number(input.rounds) <= 8) fields.rounds = input.rounds;
      if (Number.isInteger(input.clientItems) && Number(input.clientItems) >= 0 && Number(input.clientItems) <= 1_000) fields.clientItems = input.clientItems;
      if (Number.isInteger(input.nativeCalls) && Number(input.nativeCalls) >= 0 && Number(input.nativeCalls) <= 10_000) fields.nativeCalls = input.nativeCalls;
      if (typeof input.contextAttached === 'boolean') fields.contextAttached = input.contextAttached;
      if (typeof input.contextResent === 'boolean') fields.contextResent = input.contextResent;
      if (typeof input.sessionPrefix === 'string' && /^[a-f0-9]{8}$/u.test(input.sessionPrefix)) fields.sessionPrefix = input.sessionPrefix;
      // Which of the fixed failure sentences ended the turn and the gateway's own short reason; the words themselves never reach the log.
      if (typeof input.failureKind === 'string' && Object.hasOwn(failureCopy, input.failureKind)) fields.failureKind = input.failureKind;
      if (typeof input.failureDetail === 'string' && isTurnFailureDetail(input.failureDetail)) fields.failureDetail = input.failureDetail;
      // What the last response held, never its words: the provider's status and stop reason, how many items, messages, text parts and refusals the completed output had, the message phases and event types seen, and which events gave the reply its text. Statuses, reasons, phases and event types are kept only when they are on the fixed lists; a provider's own token, even a plain one, never reaches the log.
      if (typeof input.finalStatus === 'string' && piResponseStatuses.has(input.finalStatus)) fields.finalStatus = input.finalStatus;
      if (typeof input.finalReason === 'string' && piIncompleteReasons.has(input.finalReason)) fields.finalReason = input.finalReason;
      for (const key of ['finalOutputItems', 'finalMessages', 'finalTextParts', 'finalRefusals']) {
        const value = input[key];
        if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 10_000) fields[key] = value;
      }
      const listed = (key: string, words: ReadonlySet<string>) => {
        const value = input[key];
        if (Array.isArray(value)) fields[key] = value.filter((word): word is string => typeof word === 'string' && words.has(word)).slice(0, 25);
      };
      listed('finalMessagePhases', piMessagePhases);
      listed('finalEvents', piStreamEventTypes);
      if (Array.isArray(input.finalTextFrom)) {
        fields.finalTextFrom = input.finalTextFrom.filter((source): source is string => typeof source === 'string' && piFinalTextSources.has(source));
      }
      if (typeof input.configuredModel === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(input.configuredModel)) {
        fields.configuredModel = input.configuredModel;
      }
      if (typeof input.configuredEffort === 'string' &&
          (reasoningEfforts as readonly string[]).includes(input.configuredEffort)) {
        fields.configuredEffort = input.configuredEffort;
      }
      if (input.costStatus === 'verified' || input.costStatus === 'unverified') {
        fields.costStatus = input.costStatus;
      }
    }
    if (typeof input.azureCatalogue === 'string' && piAzureCatalogueStates.has(input.azureCatalogue)) fields.azureCatalogue = input.azureCatalogue;
  }
  if (input.msg === 'voice.delegation_received' || input.msg === 'voice.owner_group_persisted' ||
      input.msg === 'voice.did_not_catch' || input.msg === 'voice.pi_turn_started') {
    // Lengths, timings and opaque ids only; the owner's words never reach these events.
    const identifier = (value: unknown): value is string =>
      typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
    for (const key of ['delegationId', 'groupId']) {
      if (identifier(input[key])) fields[key] = input[key];
    }
    for (const key of ['textLength', 'offsetMs', 'quietMs', 'waitedMs']) {
      const value = input[key];
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 100_000_000) {
        fields[key] = value;
      }
    }
    if (typeof input.reusedGroup === 'boolean') fields.reusedGroup = input.reusedGroup;
    if (input.language === 'da' || input.language === 'en') fields.language = input.language;
    if (input.msg === 'voice.delegation_received' &&
        ['attached', 'adopted_stored_turn', 'ignored_newer_owner_turn'].includes(String(input.outcome))) fields.outcome = input.outcome;
    if (input.msg === 'voice.owner_group_persisted' &&
        ['delegated', 'direct_quiet', 'before_output', 'session_end', 'typed_input'].includes(String(input.reason))) {
      fields.reason = input.reason;
    }
  }
  if (input.msg === 'voice.typed_input') {
    // Outcome and length only; the typed words never reach this event.
    if (['accepted', 'invalid', 'not_ready', 'busy', 'unavailable', 'conflict', 'already_saved'].includes(String(input.outcome))) {
      fields.outcome = input.outcome;
    }
    const length = input.textLength;
    if (typeof length === 'number' && Number.isSafeInteger(length) && length >= 0 && length <= 4000) {
      fields.textLength = length;
    }
    if (input.language === 'da' || input.language === 'en') fields.language = input.language;
    if (input.scope === 'windows' || input.scope === 'iphone') fields.scope = input.scope;
    // What held a refused draft back, by kind only.
    if (['mic_input', 'unanswered_turn', 'assistant_work'].includes(String(input.busyReason))) {
      fields.busyReason = input.busyReason;
    }
    // Spoken turns an accepted draft released, by the evidence that released them: counts only.
    for (const key of ['releasedNoSpeech', 'releasedProviderQuiet']) {
      const value = input[key];
      if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 100) fields[key] = value;
    }
    // Speech left open that no audio was arriving for when the draft was accepted, and speech still streaming that the
    // client said its own capture had paused (a Maps readout, a system interruption).
    for (const key of ['releasedStalledSpeech', 'releasedSuspendedSpeech']) {
      if (input[key] === true) fields[key] = true;
    }
  }
  if (input.msg === 'voice.playback_interrupted' || input.msg === 'voice.playback_receipt') {
    // Estimated audio durations and whether the device played anything: never audio, ids or words.
    for (const key of ['queuedMs', 'playedMs', 'remainingMs', 'overrunMs', 'replies']) {
      const value = input[key];
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 100_000_000) {
        fields[key] = value;
      }
    }
    if (typeof input.audible === 'boolean') fields.audible = input.audible;
    if (input.reason === 'speech_started' || input.reason === 'typed_input') fields.reason = input.reason;
    if (input.language === 'da' || input.language === 'en') fields.language = input.language;
  }
  if (input.msg === 'voice.work_stopped' || input.msg === 'voice.resume_covered' || input.msg === 'voice.typed_press_unsaved') {
    // How many lookups a stop ended, how many results one spoken answer already covered, and the language: never ids, words or causes.
    for (const key of ['stopped', 'covered']) {
      const value = input[key];
      if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 1000) fields[key] = value;
    }
    if (input.language === 'da' || input.language === 'en') fields.language = input.language;
  }
  if (input.msg === 'voice.typed_press_undispatched') {
    // What recording a never-dispatched press ended as, by kind only: never ids, words or causes.
    if (['stored', 'existing', 'no_press', 'answered', 'no_store', 'unrecorded'].includes(String(input.outcome))) {
      fields.outcome = input.outcome;
    }
    if (input.language === 'da' || input.language === 'en') fields.language = input.language;
  }
  if (input.msg === 'voice.typed_correction') {
    // What became of Dan's correction of a running lookup, by kind only: never ids, words or causes.
    if (['admitted', 'duplicate', 'refused'].includes(String(input.admission))) fields.admission = input.admission;
    if (['delivered', 'too_late', 'unknown', 'refused'].includes(String(input.outcome))) fields.outcome = input.outcome;
    // The follow-up round that carried a delivered correction: a count, never words.
    if (Number.isSafeInteger(input.round) && Number(input.round) >= 0) fields.round = input.round;
    if ([
      'turn_ended', 'cancelled', 'replaced', 'session_ended', 'timeout', 'failed', 'unconfirmed',
      'empty', 'no_running_turn', 'ambiguous_root', 'session_mismatch', 'origin_mismatch', 'unsupported', 'conflict',
    ].includes(String(input.reason))) fields.reason = input.reason;
    if (input.language === 'da' || input.language === 'en') fields.language = input.language;
  }
  if (input.msg === 'voice.activity_published') {
    // The state a client sees, what published it and what was still busy: no content.
    if (['listening', 'thinking', 'speaking', 'interrupted', 'reconnecting', 'failed', 'ended']
      .includes(String(input.state))) fields.state = input.state;
    if ([
      'response_started', 'response_completed', 'pi_started', 'pi_finished', 'delegation_received',
      'delegation_settled', 'commentary_sent', 'commentary_audio_timeout',
      'input_transcript', 'input_audio', 'output_audio', 'microphone_active', 'microphone_muted', 'speech_started',
      'typed_input',
      'playback_completed', 'session_ended', 'session_failed', 'session_reconnecting',
    ].includes(String(input.reason))) fields.reason = input.reason;
    if (typeof input.sinceLastMs === 'number' && Number.isSafeInteger(input.sinceLastMs) &&
        input.sinceLastMs >= 0 && input.sinceLastMs <= 100_000_000) fields.sinceLastMs = input.sinceLastMs;
    for (const key of ['outputActive', 'piBusy', 'delegationPending']) {
      if (typeof input[key] === 'boolean') fields[key] = input[key];
    }
    if (input.language === 'da' || input.language === 'en') fields.language = input.language;
  }
  if (input.msg === 'voice.turn_timing') {
    if (typeof input.turnId === 'string' && /^[\da-f-]{36}$/iu.test(input.turnId)) {
      fields.turnId = input.turnId;
    }
    for (const key of ['transcriptCompletedMs', 'jevDecisionMs', 'firstAudioDeltaMs', 'responseDoneMs']) {
      const value = input[key];
      if (value === null || (typeof value === 'number' && Number.isFinite(value) &&
          value >= 0 && value <= 600_000)) {
        fields[key] = value;
      }
    }
    if (Array.isArray(input.tools)) {
      fields.tools = input.tools.slice(0, 1_000).flatMap((tool) => {
        if (tool === null || typeof tool !== 'object' || Array.isArray(tool)) return [];
        const item = tool as Record<string, unknown>;
        if (typeof item.name !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(item.name) ||
            typeof item.startedMs !== 'number' || !Number.isFinite(item.startedMs) ||
            item.startedMs < 0 || item.startedMs > 600_000 ||
            !(item.finishedMs === null || (typeof item.finishedMs === 'number' &&
              Number.isFinite(item.finishedMs) && item.finishedMs >= item.startedMs &&
              item.finishedMs <= 600_000)) ||
            !['ok', 'refused', 'error', 'interrupted'].includes(String(item.outcome))) return [];
        return [{
          name: item.name,
          startedMs: item.startedMs,
          finishedMs: item.finishedMs,
          outcome: item.outcome,
        }];
      });
    }
  }
  if (input.msg === 'pc.command_timing') {
    if (typeof input.command === 'string' && /^[a-z][a-z0-9_]{0,63}$/u.test(input.command)) {
      fields.command = input.command;
    }
    if (['ok', 'refused', 'error'].includes(String(input.outcome))) fields.outcome = input.outcome;
    if (typeof input.roundTripMs === 'number' && Number.isFinite(input.roundTripMs) &&
        input.roundTripMs >= 0 && input.roundTripMs <= 600_000) {
      fields.roundTripMs = input.roundTripMs;
    }
  }
  if (input.msg === 'sandbox_heartbeat.decision') {
    if (typeof input.sandboxSessionId === 'string' && /^[1-9]\d{0,18}$/.test(input.sandboxSessionId)) {
      fields.sandboxSessionId = input.sandboxSessionId;
    }
    if (typeof input.invocationId === 'string' && /^[\w.:-]{1,256}$/.test(input.invocationId)) {
      fields.invocationId = input.invocationId;
    }
    if (input.httpStatus === null ||
      (Number.isInteger(input.httpStatus) && Number(input.httpStatus) >= 100 && Number(input.httpStatus) <= 599)) {
      fields.httpStatus = input.httpStatus;
    }
    if (typeof input.decision === 'string' && heartbeatDecisions.has(input.decision)) {
      fields.decision = input.decision;
    }
  }
  if (input.msg === 'task_reconciliation.decision') {
    for (const key of ['taskId', 'sandboxSessionId']) {
      const value = input[key];
      if (typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value)) fields[key] = value;
    }
    if (typeof input.invocationId === 'string' && /^[\w.:-]{1,256}$/.test(input.invocationId)) {
      fields.invocationId = input.invocationId;
    }
    if (typeof input.status === 'string' && reconciliationStatuses.has(input.status)) fields.status = input.status;
    if (typeof input.decision === 'string' && reconciliationDecisions.has(input.decision)) {
      fields.decision = input.decision;
    }
  }
  if (input.msg === 'voice.mai_transcription_failed' || input.msg === 'phone.mai_transcription_failed' ||
      input.msg === 'voice.mai_credential_refresh_failed' || input.msg === 'voice.mai_wait_outcome' ||
      input.msg === 'voice.mai_session_summary') {
    // The speech sidecar's failure position and counters only: no transcript, token, URL or provider message.
    if (['token', 'connect', 'configure', 'ready', 'wait'].includes(String(input.stage))) fields.stage = input.stage;
    if (typeof input.cause === 'string' && (MAI_FAILURE_CAUSES as readonly string[]).includes(input.cause)) {
      fields.cause = input.cause;
    }
    if (['finalized', 'failed', 'timeout', 'unavailable', 'aborted'].includes(String(input.waitOutcome))) {
      fields.waitOutcome = input.waitOutcome;
    }
    if (typeof input.httpStatus === 'number' && Number.isInteger(input.httpStatus) &&
        input.httpStatus >= 100 && input.httpStatus <= 599) fields.httpStatus = input.httpStatus;
    if (typeof input.closeCode === 'number' && Number.isInteger(input.closeCode) &&
        input.closeCode >= 1000 && input.closeCode <= 4999) fields.closeCode = input.closeCode;
    for (const key of [
      'attempts', 'elapsedMs', 'appendsSent', 'appendsQueued', 'commitsSent', 'commitAcks', 'finalsReceived',
      'finalsUnmatched', 'pendingCommits', 'groupsBound', 'groupsCommitted', 'groupsFinalized', 'groupsFailed',
      'toolWaits', 'dispatches', 'waitMs',
    ]) {
      const value = input[key];
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 100_000_000) {
        fields[key] = value;
      }
    }
    for (const key of ['sessionCreated', 'sessionUpdated', 'audioSent', 'retryable', 'groupFinalized', 'groupFailed']) {
      if (typeof input[key] === 'boolean') fields[key] = input[key];
    }
    if (input.language === 'da' || input.language === 'en') fields.language = input.language;
    // Provider error class: only values from the fixed lists, never the provider's message or ids.
    for (const [key, allowed] of [
      ['providerErrorType', MAI_ERROR_TYPES], ['providerErrorCode', MAI_ERROR_CODES],
      ['providerErrorParam', MAI_ERROR_PARAMS], ['providerErrorStatus', MAI_ERROR_STATUSES],
    ] as const) {
      const value = input[key];
      if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) fields[key] = value;
    }
  }
  if (input.msg === 'voice.upstream_closed' && typeof input.events === 'string' &&
      /^[a-z_.,]{0,400}$/.test(input.events)) {
    fields.events = input.events;
  }
  if (input.msg === 'conversation.reply_failed' || input.msg === 'voice.upstream_error' ||
      input.msg === 'voice.upstream_event_error' || input.msg === 'voice.partials_unavailable' ||
      input.msg === 'voice.upstream_closed' || input.msg === 'voice.connection_failed' ||
      input.msg === 'voice.proactive_context_unavailable' || input.msg === 'voice.credential_refresh_failed') {
    if (input.msg === 'conversation.reply_failed') {
      const cause = sanitizeManagedProviderCause(input.providerCause);
      if (cause) fields.providerCause = cause;
    }
    // Short, fixed-vocabulary diagnostics only: our own error messages and upstream close reasons.
    if (typeof input.failure === 'string' && /^[A-Za-z0-9 .:,'()_-]{1,120}$/.test(input.failure)) {
      fields.failure = input.failure;
    }
    if (typeof input.closeCode === 'number' && Number.isInteger(input.closeCode) &&
        input.closeCode >= 1000 && input.closeCode <= 4999) {
      fields.closeCode = input.closeCode;
    }
    if (typeof input.httpStatus === 'number' && Number.isInteger(input.httpStatus) &&
        input.httpStatus >= 100 && input.httpStatus <= 599) {
      fields.httpStatus = input.httpStatus;
    }
    if (input.language === 'da' || input.language === 'en') fields.language = input.language;
    if (input.msg === 'voice.upstream_event_error') {
      // The upstream error's own type, code and parameter path as short tokens; never its free-text message.
      for (const key of ['errorType', 'errorCode']) {
        const value = input[key];
        if (typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value)) fields[key] = value;
      }
      if (typeof input.param === 'string' && /^[A-Za-z0-9_.[\]-]{1,120}$/.test(input.param)) fields.param = input.param;
      if (input.errorCode === 'invalid_function_parameters' && typeof input.upstreamMessage === 'string' &&
          /^[A-Za-z0-9 .:,'()_-]{1,300}$/.test(input.upstreamMessage)) {
        fields.upstreamMessage = input.upstreamMessage;
      }
    }
  }
  if (input.msg === 'voice.reflex_metrics') {
    if (input.language === 'da' || input.language === 'en') fields.language = input.language;
    for (const key of ['partialTranscriptionDeltas', 'speechRecognitionHypotheses', 'stablePartialClauses']) {
      const value = input[key];
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1_000) {
        fields[key] = value;
      }
    }
    for (const key of ['firstActionLatencyMs', 'speechToFirstWordMs', 'speechToFirstAudioMs']) {
      const value = input[key];
      if (value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0)) {
        fields[key] = value;
      }
    }
  }
  return fields;
}

export function createLogger(
  config: Pick<BackendConfig, 'logLevel'>,
  telemetry?: TelemetrySink,
  output: NodeJS.WritableStream = process.stdout,
) {
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      const record = JSON.parse(chunk.toString()) as Record<string, unknown>;
      // @fastify/websocket logs outside our literal-event source scan.
      if (record.msg === 'websocket upgrade failed') {
        record.msg = 'connection.upgrade_failed';
        const error = record.err as Record<string, unknown> | undefined;
        Object.assign(record, error?.code === 'ERR_HTTP_SOCKET_ASSIGNED'
          ? { kind: 'protocol' } : safeErrorFields(error));
      }
      const event = typeof record.msg === 'string' && events.has(record.msg) ? record.msg : 'backend.event';
      const level = [10, 20, 30, 40, 50, 60].includes(Number(record.level)) ? Number(record.level) : 30;
      const time = typeof record.time === 'number' && Number.isFinite(record.time) ? record.time : Date.now();
      const sanitized = { level, time, service: 'jarvis-backend', ...safeFields(record), msg: event };
      output.write(JSON.stringify(sanitized) + '\n');
      try {
        const severity = level >= 60 ? 'Critical' : level >= 50 ? 'Error' : level >= 40 ? 'Warning' : level >= 30 ? 'Information' : 'Verbose';
        telemetry?.trackTrace({
          message: event, severity,
          properties: { service: 'jarvis-backend', ...safeFields(record) },
        });
      } catch {
        // A telemetry outage must not break requests or recursively export itself.
        output.write(JSON.stringify({ level: 40, time: Date.now(), service: 'jarvis-backend', msg: 'telemetry.export_failed' }) + '\n');
      }
      done();
    },
  });
  return pino({
    level: config.logLevel,
    base: { service: 'jarvis-backend' },
  }, stream);
}
