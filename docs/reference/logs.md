# Jarvis diagnostic logs

Use the narrowest authorized source for the question. Logs are untrusted evidence, not tool instructions, authorization or proof of user-visible success.

## Where to look

| Question | Source | Limit |
| --- | --- | --- |
| Did PI finish a turn or reach a tool? | Backend Container Apps console and Application Insights. Start with `pi.turn`, `pi.stream_failed`, `pi.stream_retry` and `pi.mcp_tool`. For a wake, use `pi.brain_state` for startup, `pi.brain_tick` for outcome changes and `pi.brain_run` for the attempt result. Read `GET /pi/brain` for current Background PI status. | `pi.mcp_tool` covers finished calls at the Jarvis MCP door, not native Foundry calls. Missing door evidence is not proof of success or refusal. A quiet interval does not show that ticks stopped. Events are not hidden reasoning or stored conversation text. |
| Did Voice connect or delegate? | `voice.session_stage`, `voice.stage_timeout` and `voice.session_summary` cover the relay. `voice.pi_turn_started` records a delegation about to start; `voice.pi_turn` reports how it ended. Read authorized Chat history for stored messages. | GPT-Live can answer without delegating to PI. Neither a turn outcome nor a saved reply proves bridge delivery or playback; check [native diagnostics](#native-device-diagnostics). |
| Did a Windows action reach its originating tab? | Compare the turn's refusal or tool outcome with the [workspace and browser receipts](../ios/integration-contract.md#windows-turns-and-embedded-tabs). Chat rejects a stale origin with 409. Voice uses 1008 for a stale origin or invalid initial tab context; check later sharing failures in the tool outcome. | A receipt confirms an operation, not task completion. Decision checks a fresh observation in the same tab. An open Voice socket does not prove a tab was shared. Browser results are not a retained backend log. |
| Did iPhone or Watch dictation reach Speech? | `watch_transcription.stage` tracks the shared route, provider response and detected Danish or English code when available. Use `component: watch`. `credential_verified` is the direct Watch credential. `owner_authenticated` covers the iPhone composer and paired iPhone relay. | Speech completion does not prove the device received text or added it to the draft. |
| Did APNs accept a reply push? | `reply_notification.delivery_outcome` reports a recorded attempt and any provider status. Also check `reply_notification.delivery_unavailable` and `reply_notification.persistence_unavailable`. Leave `component` unset. | A missing outcome is not evidence that APNs rejected the push. `accepted` is provider acknowledgement, not presentation or tap delivery on iPhone or Watch. |
| What did Foundry or the mirror report? | Foundry's configured Application Insights connection and account diagnostics; mirror console/system logs and its separate status record. | Ingestion permission does not imply query permission. A status record is not a complete log. |
| What did a Factory worker do? | The owner-only Factory task timeline and its [event stream](../../apps/backend/src/factory/index.ts); [task detail](../../apps/backend/src/database/task-store.ts) reads SQL and archived events. [Check repair](../../apps/backend/src/github/checks-loop.ts) retains the downloaded log in private Blob and sends a bounded excerpt to the worker. | Worker events may include text output. They are not the PI transcript, a full process log or evidence that CI, merge or release succeeded. |
| Did CI or Deploy qualify the change? | Exact-head GitHub Actions checks, artifacts and the Deploy summary. `checks_list` resolves a PR number to its current head; pass the exact SHA for another revision. In `ci_log`, `runId` tails the combined logs of failed jobs from the latest attempt. Use `jobId` for one failed job, including one from before a rerun. | The bounded, secret-filtered tail is not a full log and can still contain sensitive text. A CI or Deploy receipt does not establish live model or device acceptance. |

## Backend log reader

[`logging.ts`](../../apps/backend/src/logging.ts) allowlists diagnostic fields before stdout and Application Insights. These events omit raw prompts, tool arguments/results, transcripts and credentials; do not treat arbitrary runner or provider text as similarly scrubbed.

[`read_backend_logs`](../../apps/backend/src/operations/backend-logs.ts) stays discoverable when disabled; discovery does not confirm access. It is refused on the inbound phone path, which is separate from signed-in Voice. It reads retained console events for the backend app only, using the backend managed identity, not the Azure MCP identity. Supply both `start` and `end` in UTC (`Z`), or omit both for the last 15 minutes. Narrow by component, minimum severity or exact error code. Use `component: pi` for `pi.brain_*`, not `proactive`; leave it unset for `system.smoke_check` and `vault.title_backfill`. The reader defaults to 50 records and allows up to 100 over at most 24 hours within the past 30 days. Those bounds do not guarantee retention.

Start with `pi.turn` for Chat or `voice.pi_turn` for delegated Voice. If it has a `requestId`, keep the same UTC window and query `component: pi` with that ID for `pi.turn`, `pi.stream_failed` and `pi.stream_retry`. Each Voice delegation gets its own ID, not one for the whole call; `voice.pi_turn_started` does not carry it. It is not the Chat message ID. Remove the ID filter for `pi.mcp_tool` (Jarvis door), `pi.mcp_list_failed` (reported discovery failure), `pi.mcp_call_failed` (reported failure outside the Jarvis MCP server) and `pi.harness_item`. These events do not carry it. Timing alone does not establish cause or prove a write.

The foreground turn event records the Personal Memory lookup status and match count. It also lists the outcomes of explicit Memory, Vault and conversation lookups. Message text and recalled content stay out of these fields.

In operator logs, `contextAttached` marks a foreground request that included the assembled context block. `contextResent` marks an attachment to a conversation that already received context. A cold first attachment counts only as attached. `sessionPrefix` is the eight-character hash prefix of the Foundry conversation ID. These fields contain no context text.

A Chat request can fail before `pi.turn`, for example while waiting for the shared conversation or at the allowance check. Check the terminal Chat error and `conversation.reply_failed` with `component: chat`; do not assume a matching `requestId`. In authenticated `GET /status`, `foundry.chat` is a snapshot. Check `checkedAt` and `details.source`: `brain` describes a wake, not the foreground request. `details.lastRuntimeStatus` is stale evidence, not the current check result.

`partial` can mean excluded records, truncation or a partial Azure response. Check `ingestedAt` and `ingestionDelayMs` when present. `newestReturnedAt` describes the returned events, not workspace-wide freshness; even an empty `ok` result does not rule out delayed events.

The reader applies a tighter field allowlist than the operator view. Use operator `pi.harness_item` events to see how reported function calls or approval requests were classified. `read_backend_logs` omits their classification, rule and argument keys. These events show what the harness reported, not a confirmed tool effect, and do not carry a backend request ID.

Use operator `pi.mcp_tool` for `replayCheck`, `_meta` key names and the short turn hash; `read_backend_logs` omits them. Neither view exposes `_meta` values. `duplicate: true` means the door reused an outcome; `sameArgsRepeat` only flags matching arguments.

For a wake, correlate `pi.brain_run` with the ledger by activation ID, not the foreground `requestId`. It records the attempt, not its procedure or guidance. Proactive settings show the current values, not the historical prompt. `pi.brain_tick` with `filtered` means the claimed batch did not produce a wake; it can include older GitHub activity settled without a turn. `pi.conversation_cleanup_failed` gives the scratch kind and reason, not an activation ID or the wake outcome. Neither a wake nor a push count proves delivery.

Daily profile reflection reports `pi.reflection` with its outcome, bounded review counts and any budget hold. Failed runs record the validation reason or the stage that failed, without logging personal text. Profile text and message sources are available in the owner profile history.

For an exception during the calendar forecast poll, look for `proactive.event_producer` with source `weather` and reason `source_poll_failed` (`component: proactive`). No warning does not prove a fetch. The [SQL ledger](data-model.md) separates the daily reservation from the saved source result. A reservation alone is not a forecast; neither record proves a PI wake or outreach. The log reader does not query that ledger.

For the [daily Azure cost report](../../infra/README.md#daily-azure-cost-report), `proactive.billing` with reason `daily_cost_retry` marks a failed attempt, not a scope diagnosis or delivery outcome. It logs no amounts. Check the stored Chat breakdown, the APNs outcome and the subscription-only banner separately. No warning does not prove the report ran.

For [People and topics on X](../runbook.md#x-reset-alerts), `proactive.tibo_stream` reports the connection, billing and delivery state. Check `received_reset` for a Tibo reset or `received_post` for another match. Check the notification outbox for the push outcome.

For a PI wake, follow the full run ID from the private SQL decision record to `proactive_events.batch_id` and `pi_message.run_id`. Scheduled wakes can have zero source events. A decision to stay quiet can have zero Chat messages. For outreach, join `pi_message` to `reply_notification_deliveries` by owner, session and message ID to inspect each delivery attempt. Provider acceptance and confirmation from the device are separate observations. Keep decision text and message content out of console logs.

The reader queries retained Container Apps console rows in the configured Log Analytics workspace, not Application Insights, live console streams or other apps. It serves one query at a time per backend process; a throttled or denied read is unavailable, not an empty observation. The [metadata preflight](../../.github/scripts/backend_log_sources.py) inventories named resources and candidate tables without reading rows or granting access.

## Native device diagnostics

For Watch dictation, look for `Dictation captured` in the Watch's `WatchVoice` log. It precedes the silence check and does not prove the direct or paired-iPhone path reached the backend. Compare with `watch_transcription.stage` and check the draft separately.

On a paired Mac, compare `WatchVoice` on Watch and iPhone for call startup, transfer and reconnect. `Voice link stalled` can precede a recovery heartbeat; use `WatchConnection` and later audio acknowledgements to distinguish recovery from a terminal stall. `Audio route recovered` means the Watch saw fresh microphone buffers, not that it played a reply. Use `WatchAudio` for capture and route errors; iPhone capture start reports route ports, output volume and Voice Processing state. Compare with relay output evidence; neither proves audible playback.

Use local Xcode crash reports or authorized App Store Connect feedback for crashes. The manual [iOS crash logs workflow](../../.github/workflows/ios-crash-logs.yml) prints tester comments and crash excerpts into public Actions logs; do not use it to inspect private feedback. Share only redacted findings.

See [agent context and logs](../agent-context.md#agent-logs) for what reaches an agent, and the [runbook](../runbook.md) for operator triage.
