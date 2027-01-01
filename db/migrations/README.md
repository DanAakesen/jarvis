# SQL migration format

Append reviewed files as `NNNN_name.sql`, for example `0001_core_tables.sql`.
Use four unique digits and lowercase letters/underscores in the name. Each file
is one executable SQL Server batch without `GO`, at most 1 MiB. The backend reads
at most 1,000 migration files, in ordinal sequence order. `0001_core_tables.sql`
creates the `dbo` tables `settings`, `jarvis_sessions`, `messages`, `activity`,
`projects`, `tasks`, `tool_calls` and `task_events`;
`0002_sandbox_operations.sql` creates `sandbox_sessions`, `sandbox_turns`,
`artifacts`, `webhook_deliveries` and `credential_status`;
`0009_github_release_records.sql` creates `pull_requests`, `releases`,
`workflow_runs` and `deployments`. `0010_idle_expired_sessions.sql` adds the
`idle_expired` session end reason.
`0011_alert_deduplication.sql` adds unique alert activity keys.
`0014_teams_notifications.sql` adds the personal Teams conversation and
expiring confirmation records.
`0015_screen_frame_usage.sql` adds the screen-frame usage metric and index.
`0017_phone_call_sessions.sql` adds persistent session and confirmation
references for phone calls.
`0018_tool_call_refused_outcome.sql` records refused Jarvis tool calls so daily
usage counts include all outcomes. Its down migration refuses to remove the
constraint while refused rows exist, preserving their truthful outcomes.
`0019_workspace_artifacts.sql` adds owner-scoped image artifact metadata;
private image bytes remain in the existing `artifacts` Blob container.
`0020_chat_message_steering.sql` adds per-message language overrides and the
persisted interrupted-reply marker.
`0024_dismiss_board_deployment_failures.sql` adds deployment failure receipts
for permanent replay protection, including collapsed failures without a release,
and dismisses historical board-sync
deployment failure activity. It retains rows and existing owner dismissal
timestamps. Its down batch drops the receipts but never resurrects dismissals;
restoring pre-cleanup visibility requires a reviewed backup restore.
`0027_vault_knowledge_graph.sql` adds index timestamps to vault chunks and
persists parsed note-link targets for the vault knowledge graph.
`0028_json_embeddings_without_vector.sql` stores nullable JSON embeddings for
memories and vault chunks only when SQL Server does not expose the `vector` type.
`0030_foundry_usage_cost_coverage.sql` adds model/role attribution and USD cost
estimates to usage rows.
`0031_embedding_model_identity.sql` records the deployment name for memory and
vault embeddings and permits durable embedding-reindex background jobs.
`0032_conversation_search.sql` indexes conversation message timestamps for
date-bounded search; its setup batch adds an optional full-text message index.

Every migration has a reverse batch with the same name in `down/`, under the
same format rules. Startup never reads `down/`. Down scripts drop data: only
`revertMigration` runs one, under the same lock and transaction as startup. It
reverts only the latest applied migration and deletes its ledger row with it.

Startup acquires transaction-owned `jarvis.schema-migrations`, creates the
`dbo.schema_migrations` ledger and validates applied names/checksums against an
unchanged prefix of these files. All pending batches and ledger writes commit
together. Concurrent replicas wait for the same lock and cannot apply twice.
Failure or cancellation rolls back the transaction; startup does not listen.

Never edit, remove or reorder a migration that has been applied. Correct it with
a new numbered migration. Never manually edit the ledger. Back up before a
production data change and describe compatibility/restore handling in its PR.
Startup applies forward SQL only. Offline tests check that each reverse batch
exists and can be read. SQL Server CI exercises forward migrations and database
contracts, not every rollback. A production revert needs a backup and Dan's
approval first, and the backend revision that expects the reverted schema must
not be running.

`setup/*.sql` contains idempotent, non-ledger setup batches that run after the
numbered migrations commit. For example, `setup/0016_long_term_memory.sql`
creates the optional full-text catalog and index on `dbo.memories` when
full-text search is installed. This must run outside the migration transaction
because Azure SQL does not allow `CREATE FULLTEXT INDEX` inside an explicit user
transaction. Reverting `0016_long_term_memory.sql` drops the memory tables,
which removes that index; the now-empty full-text catalog remains available for
a later setup run.

`0036_folio_lowercase_ids.sql` lower-cases Folio item ids that 0035 built from upper-case uniqueidentifier text; its down script is a no-op.

`0040_message_visual_context.sql` adds nullable, size-bounded JSON metadata to
messages for visual observations (source, capture time, bounded answered
question, optional turn correlation and description). Existing rows stay null;
deploy the migration before code that reads/writes metadata. The down batch drops the constraint and column,
discarding visual metadata but preserving message text. Revert the dependent
backend revision first and obtain Dan's approval before a production rollback.

`0060_daily_health_processing_state.sql` makes active upload processing visible
as `processing`, with the existing attempt deadline serving as a restart-safe
claim lease. The down batch refuses to run while any claimed row remains in that
state; disable the worker and let each claim complete or expire before rollback.
Pending/quarantined evidence and processed records remain intact.

`0064_owner_sessions.sql` adds `dbo.owner_sessions` for the optional 10-day owner
session (#1217). Rows hold a SHA-256 hash of the session secret, never the
secret, and the owner's object id, display name, optional device label and the
creation, last-use, idle-expiry, absolute-expiry and revoked-at times. The table
is read and written for session requests only when `JARVIS_OWNER_SESSION_ENABLED`
is exactly `true`. With the switch off, verification stops immediately and each
process start with SQL configured attempts one background revoke of active
sessions; without SQL there is no boot revoke. This may wake a paused serverless
database. Its down batch drops the table. Sessions are revocable credentials, not
evidence, so dropping them is the same as revoking every session: the owner signs
in again. Deploy the migration before the backend revision that uses the table.

`0066_research_result_recovery.sql` stores the Folio entry and Workspace delivery
state on completed research jobs. The down batch removes only those references;
saved reports and Folio entries remain untouched.

`0067_workspaces_identifiers.sql` renames the saved-item table to
`dbo.workspace_items` and adds `result_workspace_item_id`. A `dbo.folio_items`
synonym and synchronization trigger preserve existing SQL callers; the down
batch restores the old table/column names without deleting saved items. Updating
one result column mirrors it to the other. Writing NULL to only one result alias
clears both aliases and the delivery status; when both columns are written with
one NULL and a valid delivery status, the trigger synchronizes from the non-NULL
value.

`0068_issue_delivery_origin.sql` adds a unique nullable task issue-delivery ID and
an internal issue-to-conversation-origin association. Message retention cascades
association removal. The down batch drops the new association, index and column;
it does not remove tasks, issues, conversations or notification receipts.


`0076_proactive_context.sql` expands the existing proactive source-status and alert-class constraints for Health, nutrition, notes, memory and normal model insights. Apply it before the corresponding backend. It creates no table and rewrites no historical record. The down batch refuses rollback while new-source statuses or insight receipts exist, preserving history rather than deleting it to force a downgrade. Coordinate the backend with a native client that recognizes the four new source IDs.

`0077_proactive_conversation_context.sql` adds one owner-keyed notification selection (finding UUID and timestamp). Apply before the compatible backend, then the updated native client. It changes no findings or messages. Its down batch drops selection metadata only; revert the dependent backend first. Live rollback remains primary/owner-controlled.

`0078_watch_task_submissions.sql` stores owner/submission-keyed Watch task receipts.
Resolved fields, including the due instant and timezone, are saved before the
vault write; the result receipt and vault marker reconcile retries after an
ambiguous response. Apply before the Watch-task backend, then the compatible
native client. The down batch refuses to remove nonempty receipts because doing
so could allow duplicate creation. No existing task dates or reminder policies
are migrated.

`0080_proactive_events.sql` adds the event queue and the outreach ledger for the event-driven proactive path (#1858). `proactive_events` holds one row per event (free-text source, kind and summary, JSON detail, unique per owner and dedupe key, lease and retry columns, free-text outcome, the model batch that handled it). `proactive_event_batches` records every model call before it is made, so the daily limit counts failed calls too. `proactive_outreach` holds each outreach with its tier (`low`, `medium`, `high`), the model's reasoning, delivery results and the owner's thumbs rating. Apply before the compatible backend; the backend does nothing with the tables until events arrive. The down batch refuses rollback while outreach rows exist, because they carry the owner's feedback; the queue can be dropped.

`0097_pi_proactive_integrity.sql` makes the PI queue carry stable active identities, material-version hashes and `not_before_at` times for source-linked follow-ups. It also retains owner-scoped outgoing PI message text, evidence references and pending follow-up IDs alongside the existing session/message IDs, so later Chat or Voice turns can recover what Dan is answering. The down batch refuses to discard populated identities, scheduled follow-ups or delivery context.

`0098_pi_situation_followup_outbox.sql` persists each relevant follow-up desired-state change in the same transaction as the situational revision. The existing event consumer reconciles only the exact current revision, in order, so a failed or superseded queue write cannot leave committed state without a durable retry. Its down batch refuses to drop pending outbox work.

`0099_pi_review_integrity.sql` makes queue invalidations explicitly reopenable with a fresh event generation, persists source-disable epochs, records provider-observed and live-lookup reference authority, and reserves policy revision plus worst-case proactive cost on the event batch. The actual spend reconciles that reservation in the same transaction as the spend ledger. Its down batch refuses to discard reference-authority receipts.

`0100_pi_observation_generations.sql` separates source verification time from original occurrence time and converts authority into explicit active/stale generations. Disabling a source retains and marks its active receipt stale; a newer verification inserts the next active generation instead of overwriting the invalidated receipt. Source status, authority, state and follow-up outbox can therefore share an exact verified generation. Its down batch refuses to collapse retained history.

`0101_pi_pending_lookup_authority.sql` keeps independent live-lookup receipts pending (`activated_at IS NULL`) until the exact material/verification tuple is consumed by an atomic situation commit. Active authority remains unique and only the commit can retire its predecessor.

`0102_owner_reminder_delivery_outbox.sql` keeps `owner_reminder_schedules` as
the owner request and adds one durable APNs outbox row per reminder occurrence
and immutable native registration reference. It also adds retry/diagnostic
summary fields, recipient-state terminalization to the shared registration
delete trigger and a stable no-duplicate uniqueness key. The matching down batch
refuses to discard delivery evidence or newer schedule state.

`0103_vault_note_metadata.sql` keeps one listing row per indexed note, even if
it has no searchable body. It seeds existing paths, blob SHAs and dates from
the chunk index. Once the index is ready, sync fills missing titles in bounded
newest-first batches and the owner summary route can fill titles by exact path.
Lists use readable filenames until the title is filled.
The down batch drops only the derived metadata, not the vault or search chunks.
Roll back the dependent backend before running it.

`0104_voice_window_message_size.sql` allows one archived Voice window up to the generated-view size limit. Rollback preserves existing windows and refuses if any exceed the earlier limit.

`0105_proactive_brain_instructions.sql` stores an optional owner override for the background procedure.

`0108_nutrition_estimate_drafts.sql` keeps one proposed food estimate per owner and conversation. Confirming it uses the stored portion and nutrients. Rolling back removes pending proposals only.

`0109_service_status_evidence.sql` stores the latest conclusive service result for Foundry Chat, Voice, embeddings and the agent runner. Earlier revisions can ignore the table. Reverting drops those saved observations.

`0110_nutrition_estimate_decisions.sql` binds each resolved estimate to its deciding owner reply and preserves the exact approval on retry. Its reverse migration refuses to reopen resolved drafts.

`0112_conversation_drafts.sql` stores the owner's unsent Chat text and its edit revision. Rollback requires the draft to be empty.

`0113_x_watch_reads.sql` records the UTC receipt date, X post ID and matching settings IDs for per-watch estimates. Matched rows temporarily hold the formatted Inbox notice and push choice so delivery can resume after a restart. Successful handoff clears the notice. The reverse migration preserves populated usage history.

`0114_automatic_reminder_receipts.sql` records native delivery per planned task reminder and registration. Purging a reminder also deletes its native delivery receipts. Rollback preserves pending delivery evidence.

The follow-up [0143_reminder_actions.sql](0143_reminder_actions.sql) extends both reminder paths and the shared registration. Existing devices default to the legacy categories and levels. One owner-scoped receipt binds each answered notification to its delivery and task digest. Snoozes keep the source digest and either the automatic lookup key or a reference to their repeating schedule. The automatic `snoozed` state keeps older workers from claiming a snooze. Leave the schema in place for an app rollback. Automatic snoozes wait for a compatible worker and remain subject to expiry. The down batch drops the capability and action history and refuses while snoozes or writes are in progress.

`0115_model_role_assignments.sql` moves stale global Chat, Vision, Research, Codex and Copilot choices to their current role defaults. Historical usage, existing tasks and unrelated preferences retain their original values. The down batch preserves subsequent model selections.

`0116_factory_issue_workers.sql` stores an explicit Factory CLI, model and reasoning selection by repository and issue before its Jarvis label is applied. Existing issues use their ordinary worker defaults.

`0118_factory_delivery_phases.sql` supports per-task chat and push receipts for delivery milestones.

`0119_profile_history.sql` stores dated Soul and About me snapshots for review and restore. Profile writes append a revision in the same SQL transaction as the settings update; optional message provenance links PI edits to the owner's source message. The down batch drops the history table and therefore loses undo history.

`0120_proactive_digest_windows.sql` adds a durable owner-scoped reservation for each proactive digest window.

`0121_proactive_guidance_profile.sql` copies saved Proactive preferences into an empty About me profile and records a revision. It retains the previous column and preserves the profile on rollback.

`0122_freeform_memory_categories.sql` widens Personal Memory category labels from the original four values to bounded free-form text. It preserves current and historical rows. Its down batch refuses to revert while any free-form category remains.

`0123_profile_reflection.sql` stores the durable last-processed Dan message ID and latest completed review for daily profile reflection. It links each profile revision to all contributing Dan messages. The reverse migration refuses to discard an advanced cursor or source links beyond the previous schema.

`0124_google_change_cursors.sql` checkpoints Inbox history and the primary Google Calendar by owner, account and source generation. Minimal item snapshots preserve inbox membership and prior event times for archived messages, moved events and cancellations. A compare-and-set transaction saves each page and its snapshots together. Expired provider cursors establish a fresh baseline without replaying old items as new. The reverse migration refuses to discard populated checkpoints.

`0125_pi_batch_evidence.sql` keeps the full verified source references for a finding that connects several events. The down migration preserves existing receipts and refuses to reinstate the former size limit if a receipt exceeds it.

`0126_proactive_turn_allowance.sql` allows 1–30 combined background turns per day. Existing settings and the default of 12 are preserved. Before rolling back, reduce any saved allowance above 12.

`0127_operational_documents.sql` creates the owner-scoped store for Inbox items and PI working records. It creates no Inbox items, wakes or delivery receipts. The cutover imports and verifies the legacy content in one transaction. Imported paths and hashes remain available for cleanup verification after items are edited or closed. The reverse migration refuses to discard an activated store.

`0128_retire_legacy_soul_style.sql` folds explicitly saved legacy tone and Style notes into Soul, then removes those obsolete settings. An unstored built-in tone is not treated as an owner preference. It retains a migration-only snapshot so the down batch can restore exact previous key values and remove only the passage it appended: at its original position while the Soul before it is unchanged, or the single copy when the original never held that text. A changed passage is left as it is. When the down batch cannot tell which copy it added, it refuses, changes nothing and keeps the snapshot: back up the current text, set the setting to the snapshot's `soul_value` (`""` if NULL), run the down batch again and reapply later edits, or reconcile by hand. The migration refuses to truncate guidance that exceeds the new Soul limit.

`0129_retire_proactive_guidance.sql` removes the former preference from Proactive settings after the backend has stopped selecting the column. Its migration-only snapshot preserves each nonempty original value for rollback. Neither migration changes the owner’s current About me or its history. Restore the column before rolling back to a backend that reads it.

`0130_pi_action_receipts.sql` stores each background PI write under a stable server receipt ID. The dispatcher writes the row ahead of the external write with certainty `unconfirmed`, then settles it to `confirmed` or `reported` when the tool's declaration finds a change, or discards it when nothing changed. A read, a conflict, a failed write, a replay and an idempotent no-op end with no row. A crash or an unknown outcome keeps the `unconfirmed` row, and its message tells Dan to check the action instead of saying it is done. A finished wake makes its group immediately claimable; after a process restart, inactive receipts become recoverable after six minutes. The existing brain ticker writes Chat messages and the ordinary reply outbox, and links the receipt rows to a message in the same transaction, so a failure leaves the receipts, the message and the outbox row all untouched. A failed delivery increments `delivery_attempts` and sets `retry_after`; after four attempts `abandoned_at` is set, which ends retries and is the queryable final state. Recovery leases the group and writes only from the stored receipts; it never repeats the external action or starts a model turn. The migration also adds `pi_message.action_receipt` (default 0), which keeps receipt messages out of the daily proactive message count. IDs are stored in canonical lowercase and the store returns them that way, because SQL Server renders `uniqueidentifier` in uppercase. The migration is not deployed yet, so it was changed in place. The down script refuses to drop the table while a receipt is neither linked to a message nor abandoned, then drops the `pi_message.action_receipt` column and the table.

`0131_pi_event_priority.sql` (#2229) adds event signals (including a neutral grouping key), score, reason codes, policy version, scoring method, burst count, a `collapsed_into` link to the summary item and a `priority_protected` flag to `proactive_events`, a `kind` column on `proactive_spend` (existing rows become `turn`), the append-only `proactive_priority_policies` table (text and numbers; one row per version) and the view `proactive_event_priority`. It also creates the filtered index `IX_proactive_events_pending_rank` over unprocessed rows. It marks every row that is still unprocessed when the migration runs as protected: those rows are scored and ordered but the floor never closes or folds them, so the first tick after deploy drops nothing. It adds no policy row: with none the backend uses its built-in default as version 1, and an event without a model score is ordered by the deterministic fallback and never closed. It follows 0130 (action receipts). The down migration refuses to run while any policy version above 1 exists, because those are the owner's own edits; export or delete them on purpose first. When it runs it drops the view, the table, the index and the added columns, so scores, reasons, collapse links and policy versions are lost, and a backend that predates the change must run before it.

`0132_proactive_turn_allowance_40.sql` (#2247) replaces `CK_proactive_settings_background_turns_per_day` with `BETWEEN 1 AND 40`. It changes no stored value and the default stays 12. It follows 0131. The down migration refuses to run while any saved allowance is above 30; reduce it first, then it restores `BETWEEN 1 AND 30`. The constraint stays at 40 but the application reads a stored value above 30 as 30 (`backgroundTurnAllowance.maximum`), so the settings API, the revision and the turn reservation never see more than 30 ([#2251](https://github.com/DanAakesen/jarvis/issues/2251)).

`0133_proactive_spend_rehearsal.sql` (#2249) adds `rehearsal` to `CK_proactive_spend_kind`, so the model calls of a PI rehearsal (`node dist/pi/brain/rehearsal-cli.js`) are stored apart from turns and scoring while still counting toward the monthly cap. It changes no stored row. It follows 0132. The down migration refuses to run while a `rehearsal` row exists, then restores `IN ('turn', 'scoring')`.

`0134_pi_event_wake_score.sql` (#2251) adds `wake_score` (`int NOT NULL`, default 50, `BETWEEN 0 AND 100`) to `proactive_priority_policies`. Existing versions get 50 in place: no new version, the owner's text and other numbers are unchanged. It follows 0133 (the rehearsal spend kind). The down migration drops the column and its constraints, so every stored wake score is lost and a backend that reads it must not be running.

`0135_web_search_calls.sql` (#2328) creates `dbo.web_search_calls`: one row per `search_web` call that reached Tavily (outcome, provider credits, result count, duration; no query, no result text, no key). The sum of credits since the UTC month start is the monthly cap's count and the usage report's `search_web` count. It follows 0134. The down migration drops the table, so the month's count restarts at zero and a backend that writes it must not be running.

`0136_training_log_muscle_groups.sql` (#2353) creates `daily.workout_entry_muscle_groups`: one row per trained muscle group linked to `daily.workout_entries(id)`, constrained to the fixed 12-group vocabulary and indexed by `(muscle_group, workout_id)`. It changes no existing rows in `daily.workout_entries`; reads fall back to `session_type` when a workout has no join rows. It follows 0135. The down migration drops the join table, so per-muscle-group selections stored beyond `session_type` are lost and a backend that reads or writes it must not be running.

`0137_calendar_event_alerts.sql` (#2413) adds `kind` (`task` or `calendar_event`, default `task`) to `owner_reminder_schedules`, so an alert before a calendar event uses the same schedule, ticker and delivery outbox as a task reminder; existing rows become `task`. It adds the reasons `event_changed`, `event_unavailable` and `alerts_off`, the index `IX_owner_reminder_schedules_owner_kind_state_fire`, and `owner_reminder_calendar_events`: one row per alert with the calendar id, the event id, the event's start, whether it is all day, the reminder's minutes, whether it came from the calendar's defaults and the place. It follows 0136. The down migration refuses to run while any calendar event alert exists, because its delivery evidence would be lost; when it runs it drops the table, the index and the column and restores the earlier reason list.

`0138_pi_action_receipt_failed.sql` (#2427) adds `'failed'` to `CK_pi_action_receipts_certainty` on `dbo.pi_action_receipts` so a failed background wake write settles to a persistent `failed` receipt instead of being discarded, and reaches the owner as a plain failure line. It changes no existing rows and follows 0137. The down migration rewrites any `'failed'` receipt rows to `'unconfirmed'`, then restores `IN ('confirmed', 'reported', 'unconfirmed')`.

`0139_priority_context.sql` adds a nullable SHA-256 digest on `dbo.proactive_events`. Existing revisions ignore it. Roll back the application with the column in place. The down script drops only cached digests after all readers are retired.

`0140_dictate_captures.sql` (#2301) adds `dbo.dictate_captures`: one receipt per owner and Dictate `submission_id` with the request hash, the time the server first received it, the model's decision (`decision_json`), the intent stored before any vault write (`intent_json`: the final kind and the exact task line or note it will write, as the task list path, the task identity and the SHA-256 of the line, or the note path, its capture token and its Git blob SHA), what was made (`result_json`: the task line number, or the order's conversation and message) and the undo state (`undoing`, `undone`, or `cancelled` when Undo came before the capture made anything; any of them stops the capture for good). The intent and the result are each stored only while none is stored, so parallel attempts follow one choice and the first result wins. An hourly pass drops titles, note paths and task text (`detail` and `title`) once undo has expired after 24 hours and sets `details_forgotten`; an intent or result stored after that is stripped of its `detail` as it is written. IDs, hashes, tokens and kinds stay for duplicate protection. Applying and undoing a capture hold a transaction-owned application lock named for the owner and submission; it needs no table. The filtered index `IX_dictate_captures_details` finds the rows still holding text. It is a new table only and follows 0139. The down migration refuses to run while any receipt exists, because duplicate-write protection and undo would be lost.

`0141_pi_action_source.sql` adds nullable `job_key` and `source_event_id` to the existing action receipts. Leave the links in place on application rollback. Older writers omit them. The down script removes the links alone after all readers retire.

`0142_proactive_wake_log.sql` (#2294) adds nullable wake facts (JSON, at most 2,048 characters) to `proactive_event_batches`, a separate `notice_wake_id` for server decisions on `proactive_events` and the Chat handoff time to `proactive_items`. It indexes both event links, action receipts including those without a message, and message receipts for the owner-scoped wake lookup. No backfill. Older revisions ignore the additions. Leave them in place on application rollback. After all readers and writers retire, the down script drops only the new indexes, facts, notice links and handoff markers.

`0144_pi_task_digest.sql` (#2246) adds nullable `task_digest char(64)` to `dbo.pi_action_receipts`. It follows 0143. Older rows stay null. Roll back the application with the column in place. The down script refuses to lose recorded digests.

`0145_proactive_schedule.sql` (#2611) adds nullable `schedule_json nvarchar(max)` (validated as JSON when present) to `dbo.proactive_settings` for owner-configured Europe/Copenhagen briefing (`morning`, `evening`) and digest times, and expands `CK_proactive_runs_slot` on `dbo.proactive_runs` to accept canonical `(localDate, slotId)` keys (`YYYY-MM-DD#morn`, `YYYY-MM-DD#even`) alongside the legacy `T07:00`/`T18:00` keys. Older rows stay null and resolve to the default schedule (`07:00`/`18:00`, `10:00`/`14:00`/`20:00`). Roll back the application with the additions in place; the down script refuses to run while custom `#morn`/`#even` briefing runs exist.

`0146_proactive_daily_limits.sql` (#2611) adds nullable `daily_outreach_limit` (`0..24`, default resolved as 8) and `daily_x_watch_checks_limit` (`0..24`, default resolved as 6) to `dbo.proactive_settings` so ordinary proactive outreach and X-triggered checks are independently adjustable, plus `x_watch_prompt_wake` (`bit NOT NULL DEFAULT 0`, with an owner/day filtered index for atomic reservation-time X-watch prompt wake accounting across restarts and replicas) and nullable `urgent_bypass_key` and `urgent_bypass_reason` with a filtered unique index `(owner_object_id, urgent_bypass_key)` on `dbo.proactive_event_batches` to enforce at-most-once atomic verified urgent spacing bypasses per distinct development. Older rows stay null (`x_watch_prompt_wake` defaults to `0`). Leave the columns in place on application rollback; the down script refuses to revert while custom daily limits are stored.

`0147_outreach_message_link.sql` (#2611) widens `dbo.proactive_outreach.body` to `nvarchar(1500)` so a PI message is kept whole in outreach history (it was cut to 400 characters while the message keeps 1500) and adds nullable `message_id` (`bigint`, filtered index `(owner_object_id, message_id)`) pointing at the chat message, so a message rating reaches its outreach row. Older rows keep a null `message_id`. The down script drops `message_id` only; the wider `body` stays because older revisions write at most 400 characters and narrowing it would cut stored messages. The hosted SQL fixtures cover it twice: the full-chain fixture (`reply-notification-store.integration.test.ts`, every migration applied) stores a 400+ character PI message with its `message_id` and rates it through the message, and `proactive-events.integration.test.ts` applies 0147 in its own stack, reads a row written before it (null `message_id`), rolls it back (column and index gone, `body` still 1500) and applies it again with every existing row keeping a null `message_id`.

`0148_mail_operations.sql` adds verified account bindings, owner and mailbox scoped mutation reservations, staged attachments, delayed sends and draft source links. The filtered unique resource index serializes draft changes and protects dispatched sends. Leave the tables in place on application rollback. The paired down migration refuses to lose receipts or draft links. The full-chain reply notification fixture tests cancellation, competing claims and interrupted delivery.

`0149_home_briefing.sql` adds the owner-scoped Home feed. Each conditional write rotates a unique revision. Provider authority receipts gain nullable evidence scope and a bounded set of mail subject span fingerprints, filled on observation. Leave the table and additive columns in place on application rollback. The down script refuses to lose owner feedback. The full-chain reply notification fixture exercises simultaneous writers and owner isolation.

`0150_azure_usage_cache.sql` creates `dbo.azure_usage_cache` for owner-scoped Azure Usage readings, revocations and provider waits. Newer request starts take precedence, and waits only extend. `dbo.azure_usage_refresh` coordinates readers by owner, scope and view. Its 30-second leases use SQL time and a unique holder ID. New claims reclaim expired leases for the owner. Older backends ignore the table. Leave it in place on application rollback. After all readers retire, the down script discards only this cache and its leases. A cold read then needs Azure to answer.

`0151_home_briefing_generation.sql` adds `'home'` to `CK_proactive_spend_kind` and creates `dbo.home_briefing_settings` (owner, settings revision, optional monthly ceiling in DKK between 0 and 1000) and `dbo.home_briefing_generation` (one row per owner: run lease, reservation, outcome, failure count, retry time, daily run count). Older backends ignore both tables. Leave them in place on application rollback. The down script refuses to run while any home spend or settings row exists.

`0152_conversation_draft_sent.sql` adds nullable `sent_revision` and `sent_message_id` to `dbo.conversation_drafts`: the newest draft revision a Chat message was accepted for, and that message. Existing rows stay `NULL`, which refuses nothing. Older backends ignore both columns. Rollback of the application leaves them in place. The down script refuses while any row carries a sent marker (an owner who sent from a draft keeps it, even after a later edit or an empty draft), because dropping it would let a retried send store the same draft as a second Chat message; with no marker it drops both columns and loses nothing. Draft text is never touched.

`0153_conversation_submissions.sql` creates `dbo.conversation_submissions`: one row per client submission ID (owner, ID, payload hash, kind `turn` or `steer`, session, stored message, turn message), written in the transaction that stores the Chat message so a retry of the same press finds it instead of storing a second copy. The hash is never the words. An index on (owner, message) lets history attach the receipt to each owner message. Older backends ignore the table. Rollback of the application leaves it in place. The down script refuses while any receipt exists, because dropping it would silently erase the evidence that a press or message was already accepted and let a retry store it again; an empty table is dropped and nothing is lost. A message is never touched.

`0154_conversation_voice_press.sql` widens `CK_conversation_submissions_kind` to also allow kind `voice`: one receipt per typed Voice press (Realtime or Live), in the same transaction as its Dan message and under the same owner and ID key as Chat. The hash then covers the words and the Voice context, never the words themselves, and a typed correction that joined a running press stores that press's message in `turn_message_id`. Older backends never write the kind, and read such a receipt as a different payload (the voice hash never equals a Chat hash), so they never replay it. Rollback refuses while any `voice` receipt exists, because deleting it would silently drop the duplicate-write evidence of a press that was already saved; a rollback with none restores the narrower check and loses nothing. Roll the three conversation migrations back in the order 0154, 0153, 0152; each refuses while its evidence exists, so once any owner has sent from a draft or stored a receipt the chain stays in place by design. A receipt proves only that the press was stored, not that its effects ran, so a receipt must never be deleted to unblock a rollback. The refusals are text-checked offline in `migrations.test.ts`; the hosted SQL fixtures own the live behaviour.

`0155_conversation_voice_press_undispatched.sql` adds nullable `undispatched_at datetime2(3)` to `dbo.conversation_submissions`: set once, by a typed Voice press's first writer, when the press was stored but the call had already ended, so no hand-off to the model was attempted. `NULL` (every existing row and every press on the normal path) means unknown, never "sent". The timestamp is not exposed and decides nothing; History and a replay show only the fact. Apply it before the backend revision that reads it, because every receipt read selects the column; older backends ignore it and read a marked press as unknown. Rollback of the application leaves it in place. The down script refuses while any marker exists, because dropping it would erase the only record that the press was never sent, and a client would read it as unknown and might resend it blind; with no marker it drops the column and loses nothing. Roll the four conversation migrations back in the order 0155, 0154, 0153, 0152. That is the chain as of 0155 only: once 0156 and 0157 are applied they come first, and the full order is the one under 0157.

`0156_conversation_draft_handoff.sql` adds nullable `handoff_revision`, `handoff_id` (200), `handoff_start`, `handoff_digest` (`char(64)`) and `superseded_revision` to `dbo.conversation_drafts`. The first four are written by the backend's exact draft write, in the same statement as the revision they describe, when it adds a verified stopped Windows passage; they count only while `handoff_revision = revision`, and every ordinary write leaves them behind, so a later write by any backend or replica ends them without clearing anything. `superseded_revision` is set in the Send transaction, under the draft row lock, to the last revision of the composites (the sent revision plus the passages added to it); a later Send of one of those revisions that is older than the draft is refused. Existing rows stay `NULL`, which claims and refuses nothing. Apply it after 0155 and before the backend revision that reads it, because every draft read selects the columns. Older backends ignore them, keep their own in-memory marker and never refuse a superseded revision, so a rollback of the application can accept a stale composite again, but the evidence stays in the row. Rollback of the application leaves the columns in place. The down script refuses while any row carries a handoff or superseded marker, because dropping them would erase which revision held the passage and that a composite was already sent without it; with no marker it drops the columns and loses nothing. Draft text is never touched. Roll the five conversation migrations back in the order 0156, 0155, 0154, 0153, 0152. That is the chain as of 0156 only: once 0157 is applied it comes first, and the full order is the one under 0157.

`0157_conversation_draft_handoff_run.sql` adds one nullable `handoff_run` (`nvarchar(max)`) to `dbo.conversation_drafts`, with a check constraint that it is a JSON array when set (`CK_conversation_drafts_handoff_run`). It is the unbroken run of passages the exact draft write added one after another, written in the same statement as the revision it ends at: one `{revision, start, digest}` entry per accepted passage, oldest first, where `revision` is the revision that passage made, `start` is where it starts in the draft text and `digest` is the SHA-256 of that passage alone. One array holds a run of any length, so no passage has a column of its own. The backend derives it from the row it locked, never from a caller. It counts only while its last entry equals `handoff_revision`, `handoff_start` and `handoff_digest` (so an older backend's later handoff write, which does not touch it, leaves it describing nothing) and only while the draft text from the first start is exactly those passages in order, each matching its digest. It lets a Send of any revision inside the run leave exactly the passages after it, and lets the Send transaction set `superseded_revision` to the run's last revision, so a stale composite of any of the passages is refused. Existing rows stay `NULL`, which falls back to the latest passage alone. Apply it after 0156 and before the backend revision that reads it, because every draft read selects the column; the order is 0155, 0156, 0157, then the backend. The constraint uses `ISJSON(value, ARRAY)`, which needs SQL Server 2022 or Azure SQL (the SQL Server 2019 engine has no `ARRAY` argument), so check the target engine before the deploy; CI runs SQL Server 2022. Older backends ignore it, so a rollback of the application can accept a stale composite again, but the evidence stays in the row. The down script refuses (error 51157) while any row carries run evidence, and with none it drops the constraint and the column and loses nothing. Roll the six conversation migrations back in the order 0157, 0156, 0155, 0154, 0153, 0152; this is the full chain to roll back in. Each down script refuses while its own evidence exists, so one that refuses stops the chain there and the migrations below it stay applied. This revision of 0157 replaced one that stored four fixed columns for the first boundary of a run and was never published: a database that applied the earlier file fails the ledger checksum and must be recreated, because the down script now belongs to the replacement.

`0158_live_voice_calls.sql` creates `dbo.live_voice_calls`: one row per GPT-Live 1.2 provider (Foundry) session, keyed by `provider_session_id` (a case-exact `nvarchar(128)`, so the sideband's `session.closed` and the host's orphan close converge on one row), with `jarvis_session_id`, a nullable `epoch` (the broker's connection epoch; null for an orphan the broker never made ready), `started_at` (the first sighting), `ended_at`, `elapsed_seconds` (measured by Jarvis, an estimate for comparison), `provider_seconds` (the provider's cumulative `usage.seconds`, its reported duration and not billed time; latest figure, never summed; NULL is unknown, never zero), `provider_seconds_final` (the figure came from `session.closed`), `closure` (`confirmed` only on the provider's own receipt, otherwise `unconfirmed`, which includes an orphan nobody could close) and `updated_at`. It holds no cost and no rate: no Live rate is verified, and the only evidence of an actual charge is the Azure bill (ActualCost, after its delay). The Usage report reads the calls that started in its period. The backend applies this migration at startup and listens only afterwards (`database.initialize()` is awaited before `app.listen`, and Deploy waits for `/health`), so a revision that reads the table never serves without it; the migration needs no separate step before Deploy. Older backends ignore the table. Rollback of the application leaves it in place. The down script refuses (error 51158) while any row exists, because the rows are the only record of the seconds the provider reported and of whether each session was confirmed closed; with none it drops the index and the table and loses nothing. It does not depend on the conversation migrations above.

`0159_mail_sync.sql` creates the durable Mail mirror: `dbo.mail_sync_state` (one row per account: sync stage, cursors, backoff, lease and push-watch state), `mail_threads` and `mail_thread_labels` (thread summaries and their labels), `mail_messages` (message JSON and body state), `mail_drafts`, `mail_labels`, `mail_search` (search tokens), `mail_changes` (the change feed) and `mail_files` (cached attachment bytes, least recently used first by the strictly increasing `dbo.mail_file_access` sequence, so writes in the same millisecond never tie). Every row is keyed by an account ID, the owner-bound id in `dbo.mail_accounts`, and the backend checks ownership before any read. Gmail stays authoritative: every table can be dropped and rebuilt from Gmail, so nothing here is the only copy of a message. It follows 0158 and needs nothing from it. The backend applies it at startup and listens only afterwards, so a revision that reads the tables never serves without them; it needs no separate step before Deploy. Older backends ignore the tables, and a rollback of the application leaves them in place. The down script drops all nine tables and the sequence and loses nothing that Gmail does not hold; the next start of a backend that uses the mirror rebuilds it from Gmail. Roll back in descending order (0159 before 0158), though the two are independent.

`0160_workout_links.sql` (#2796) creates `daily.workout_links`: the owner's explicit link between one logged gym entry (`workout_id`, primary key) and one synced Apple Watch workout (`apple_workout_id`, unique per owner). Manual linking is retired: nothing reads or writes the table now, and existing rows are kept. There is deliberately no foreign key to `daily.health_workouts` and no backfill. Unmerged proactive work (#2717) also used number 0160 and must take the next free number before it lands: the runner requires the applied migrations to be an unchanged prefix, so a lower number added after this release would stop backend startup. Older backends ignore the table. The down script refuses while any link exists.

`0161_pi_action_operation.sql` adds `operation_key` (a SHA-256 of the tool and its exact arguments) and `source_events` (a JSON array of the claimed event ids and stable source hashes the wake was judging) to `dbo.pi_action_receipts`, with a filtered index on `(owner_object_id, operation_key)`. Before an autonomous wake writes to the outside world it checks earlier receipts and writes its own in one locked step, so a crash, a failed turn or a second worker does not repeat the change ([rules](../../docs/architecture.md)). Both columns are written ahead of the write and stay with the receipt after delivery. Older receipts match the same run or an explicitly linked source. Without a source ID, pending events already received and eligible at receipt creation are possible matches even at zero attempts. A scheduled sweep can include a digest before its deadline, so that deadline alone never excludes a digest already received. Resolve uncertainty against the source before retrying. A backend that predates this migration writes neither column and checks nothing, so old and new replicas running together can repeat a change; see the [runbook](../../docs/runbook.md) before rolling back. The down script refuses while any operation is recorded. Unmerged proactive work (#2717) needs a number of its own, so check the next free number before either lands.

`0162_event_claim_identity.sql` adds nullable `proactive_events.claim_id`. New acquisitions write a fresh UUID. Renewal, retry and settlement use this ID across lost replies. Drain prior workers before handover. Older rows with no ID expire normally. Keep the column during route rollback.

`0163_pi_worker.sql` gives each owner one renewable PI worker token across processes and routes. A crash leaves at most a ten-minute lease. Stop and drain all workers before removing the table.

`0164_event_claim_deadline.sql` mirrors the lease deadline. The check rejects mismatched deadlines. It cannot stop an older writer clearing a claim or reusing an identical deadline. First drain and stop every old worker. Keep the compatible binary and schema on route rollback. Foreign closures invalidate claim identity, including cancellation, replacement and receipt delivery.

`0165_pi_inbox_review.sql` stores a pending scheduled or catch-up review with its greeting. A worker claims it once, recording started until success. A started review of uncertain outcome requires reconciliation. Never replay the whole morning.

`0166_pi_cache_usage.sql` preserves reported cache reads and writes in the proactive spend ledger and marks estimated input. Missing counters stay null. Retain the accounting on route rollback.

`0167_pi_inbox_review_claim.sql` keeps the original scheduled or catch-up trigger and adds a unique claim token. Only that token can recover the same take response or finish the review. A claimed row or an earlier 0165 started row remains uncertain across a restart. Known pre-execution failures release only the same claim and keep its trigger. Three deferrals leave a visible held row. Check route status after drain. Do not retry the callback automatically.

`0168_pi_spend_cap.sql` keeps a separate charge against the shared monthly cap on the spend row. A batch actual takes precedence, followed by this charge and finally the reported estimate. Do not remove the column on route rollback.

`0169_pi_run_review.sql` stores owed Inbox reviews on successful runs without greetings, including manual checks. NULL means no obligation. A claim identifies a started attempt and three deferrals hold the review. The down script refuses outstanding reviews. Existing greeting reviews remain on `pi_message`.

`0170_pi_spend_pending.sql` reserves scoring and rehearsal costs by owner and run before inference. The budget view includes pending holds, completed charges waiting for posting and posted spend. The worker recovers completed charges at startup. Mixed reflection and embedding records keep the judgment cache counters separately. Rollback refuses pending spend or populated judgment counters.

`0174_pi_message_selection.sql` lets the existing owner selection reference a PI session and message with a digest of its original content and evidence. Apply it and drain older readers before enabling message selection. The down batch refuses to drop a message selection. An older image cannot start while 0174 remains in the ledger. Follow the [backend rollback procedure](../../docs/runbook.md#backend-container-apps-revision).

`0175_reply_metadata_size.sql` replaces the Voice-window exception from 0104 with one for any Jarvis reply holding 1 to 8 blocks: up to 8 MiB of `messages.metadata`, which fits the largest reply the block and native-result contracts accept (about 7.1 MiB). All other metadata keeps 64,000 bytes. It uses `JSON_PATH_EXISTS`, so it needs SQL Server 2022 or Azure SQL. The down batch refuses while any reply exceeds the 0104 limits. An older image cannot start while 0175 remains in the ledger; follow the [backend rollback procedure](../../docs/runbook.md#backend-container-apps-revision).

`0176_factory_test_verdicts.sql` (#2946) creates `dbo.factory_test_verdicts`: one row per submitted test verdict, keyed by the client's request ID, with the project, issue, tested revision, verdict, reason codes, the private note, the build it was about and the write state (`pending` until GitHub confirms it, then `done`, or `rejected` when given up). One verdict per revision. The backend applies it at startup. The down batch refuses (error 51176) while any row exists, because the notes exist nowhere else. An older image cannot start while 0176 remains in the ledger; follow the [backend rollback procedure](../../docs/runbook.md#backend-container-apps-revision), which keeps the files and the rows.

`0177_factory_test_verdict_owner.sql` (#2946) adds two nullable columns to `factory_test_verdicts`: `lease_owner`, the token of the one attempt that may write a pending verdict to GitHub or finish its row, and `asked_event`, the GitHub event ID of the newest test request or verdict the answer was accepted on. Existing rows keep `NULL` and are picked up as before, with a later request in the same second counted as later. While a deploy overlaps, the previous instance ignores both. The down batch drops only the columns, so every row and note stays. An older image cannot start while 0177 remains in the ledger; follow the [backend rollback procedure](../../docs/runbook.md#backend-container-apps-revision).

`0178_factory_release_timeline.sql` (#3005) creates `dbo.factory_release_points` (one row per release run attempt or production deployment) and `dbo.factory_observations` (Overview memberships over time), each naming the repository it was recorded from. History starts empty; nothing is backfilled. The down batch drops both tables and the history cannot be rebuilt, so it is for a database with nothing to keep. An older image cannot start while 0178 remains in the ledger; follow the [backend rollback procedure](../../docs/runbook.md#backend-container-apps-revision), which keeps the files and the rows.

`0179_notification_actions.sql` (#2296) adds nullable per-device push kinds, a question ID and suggested answers on PI messages, and the digest and outcome for undoing one confirmed task creation. Old registrations retain all kinds and the old categories. Apply after 0178. Down refuses while those fields are used (51179). Keep the migration ledger and data when [rolling back](../../docs/runbook.md#backend-container-apps-revision).
