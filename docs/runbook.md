# Operations runbook

For the owner or an authorised operator. Look up the intended resources in the infrastructure deployment's outputs. Do not copy secret values, live content or environment identifiers into the repository or a PR.

## Deploy

1. Follow [exact-tree PR qualification](agent-context.md#merge-and-release-procedure). [Deploy](../.github/workflows/deploy.yml) runs on `main` for production inputs, including `docs/features.md`, but not for ordinary docs. Do not trigger it to validate a docs PR.
2. List `main` runs with `gh run list --workflow deploy.yml --branch main`. In `release-evidence-<attempt>`, follow `qualification` to the CI receipt and compare the tested and release trees. Check `superseded` and each component's state and source. An `applied` backend can use an existing image if PI configuration changed; check the backend job separately for an image rebuild. `checks.pi-agent` and `checks.smoke` cover provisioning and deterministic readiness, not live conversations. `accepted: true` can still mean `checks.acceptance: skipped`. After a failed or partial rollout, verify the serving revision; the receipt can lag a traffic switch. A docs merge does not replace the production receipt.
3. [Runner deploy](../.github/workflows/runner-deploy.yml) is separate and uses the configured successful infrastructure deployment. It shares production deployment concurrency; do not start a competing out-of-band release.
4. Use [PLAN.md](../PLAN.md) for delivery state and the [TestFlight procedure](agent-context.md#testflight-build) for a signed build. Readiness, signed upload, Apple processing and device acceptance are separate. Live provider or notification probes require explicit approval.

### First deployment of the interactive Google write ledger

The previous backend has no durable Gmail or Calendar claims. Its post-call audit is redacted and can be missing after a crash. It cannot safely seed the new ledger. The existing owner and submission ID receipt stops redelivery of a Chat or typed Voice press before dispatch. It does not cover a fresh ID, a new spoken turn or direct replay of a tool call on another revision.

1. Choose a quiet cutover. Let active Chat turns and Realtime and Live calls finish on the old revision. Keep their turn grants and pending writes on that worker. Do not copy, requeue or reconstruct them on a new worker.
2. Verify the serving revision and that the old workers and connections have drained. A healthy new revision alone does not establish that the old turns ended. For a lost reply, look up the original submission. Reconcile any unresolved send or booking against Gmail Sent or Calendar before initiating a new request.
3. Keep the internal Google settings rows through rollback. Use a revision that understands owner tokens, atomic claims and batch receipts. Otherwise roll forward with a compatible fix. Returning to a pre-ledger worker loses replay protection even if SQL still holds the rows. An older reader that strips claim tokens can also strand a pending write. Do not clear claims to force a retry.

## Triage

Use [diagnostic sources](reference/logs.md) and a narrow UTC window. Investigate the specific symptomatic surface, not a fresh model call.

| Symptom | Check first |
| --- | --- |
| Deploy reports `exact_qualification_missing` | Compare the merged tree with the CI receipt's PR/head and tested tree. Use a qualified PR to reconcile source; do not rerun an unqualified commit or bypass evidence. |
| New backend revision rejects a boolean at startup | Check that Bicep renders `JARVIS_BACKEND_LOGS_ENABLED` and `JARVIS_PROACTIVE_EVENTS_ENABLED` as literal lowercase `true`/`false`, not ARM's `True`/`False`. The log flag rejects other values at startup; the events flag enables only on `true`. Verify the new revision's readiness, not just the previous revision's health. |
| Tool result is missing or uncertain | Use the [PI log trail](reference/logs.md#backend-log-reader) to distinguish stream, discovery and tool failures. No matching door event does not prove refusal. A completed Maps receipt can answer the lookup without final model text. Read back a possible write before retrying it. |
| A Windows turn reports that its connection or tab changed | Check the originating app's owner feed, tab and sharing state, then compare the [browser receipt](reference/logs.md#where-to-look). Reconnect the same app; if Voice sharing ended, share the intended tab at the start of a new call. Read back an uncertain action in its original tab before retrying. |
| Watch dictation does not fill the draft | Check `watch_transcription.stage` for the backend request and Speech result. If no fresh request is visible, check [Watch capture](reference/logs.md#native-device-diagnostics), then the direct or paired-iPhone path. Speech success does not prove the draft filled. |
| Voice never starts, shows the wrong activity or does not end | Check `voice.session_stage` for `session_started`, `voice.stage_timeout` for a stall, and `voice.session_summary` for the closer and outcome. An open socket is not `jarvis.session.ready`. For Watch reconnect or quiet iPhone audio compare [device logs](reference/logs.md#native-device-diagnostics) with relay evidence; neither a saved reply nor a restarted audio route verifies playback. |
| PI in Chat or Voice calls no tool and says its turn reference is missing or misplaced, while wakes use tools | Wakes and the Deploy smoke run in fresh conversations; Chat and Voice share one owner conversation (`dbo.pi_conversation`), so a wrong belief PI wrote there is repeated in every client. Check `pi.turn` for zero tool calls. One-off recovery: delete the owner's `dbo.pi_conversation` row through the [operator SQL access](#temporary-sql-firewall-access-for-an-operator). The next turn starts a new conversation with full context. Lost: PI's in-conversation memory of earlier turns. The old Foundry conversation is orphaned, not deleted. The app's Chat history stays. A warm-up stopped mid-stream already drops the row itself. |
| Brain appears idle | Compare current Proactive status with [tick and wake evidence](reference/logs.md#backend-log-reader) to distinguish off, paused, filtered, no due work and failed. Neither GitHub activity nor a trip forecast wakes PI on its own. With `daily_cap` and queued work, compare the next due time with Copenhagen midnight. Do not enable the brain to diagnose it. |
| Monthly Azure budget warning looks wrong | Compare dated ActualCost rows for the budget’s resource group and currency from the first of the UTC month. The budget resource’s currentSpend field has no spend date. The app checks 1 to 3 minutes after every server start and every six hours, waits and tries again when Azure answers 429, and records one confirmed threshold per month. It alerts at 80 percent or more. The alert and Usage add each UTC day’s charges before rounding it to a millionth of the currency unit, so splitting a day by service, resource or meter does not change the result. Usage decides its warning state, forecast and reached date from those figures, not the four decimals it returns. Each check logs [`budget_alert.checked` or `budget_alert.check_failed`](reference/logs.md#backend-log-reader); a failure names the step that failed. |
| Daily Azure cost report is missing or partial | Check `proactive.billing` (`daily_cost_retry`, `daily_cost_exhausted`, `daily_cost_fallback`, `daily_cost_recovered`) for per-scope failure class, HTTP status, retry timing and whether afternoon recovery succeeded, and check the stored reply for each scope's state; the banner shows only the subscription summary (with same-month last-known time if unsettled). Verify [Cost Management Reader at the affected scope](../infra/README.md#daily-azure-cost-report); group access does not prove subscription access. If the reply exists, check its delivery separately. Do not replay a model turn or send a test push. |
| Reply is stored but its push is missing | Check the [APNs outcome](reference/logs.md#where-to-look). If no outcome appears in fresh logs, check the device registration and reply outbox. If APNs accepted it, check device presentation and the tap target; do not send another push just to test it. |
| Factory Live Activity stops updating when iPhone is locked | Check the Native push readiness report for `JARVIS_ACTIVITYKIT_ENABLED`. Live Activities use the same protected production APNs configuration as reply notifications. Verify registration and a task update on device after activation. |
| Status smoke is degraded | Read authenticated `GET /status` for retained results and `system.smoke_check` for the allowlisted reason. Treat a stale runtime snapshot as historical, not recovery. `GET /status/smoke` can run live conversation checks; it is not deterministic Deploy readiness. Do not call it without explicit approval for that live test. |
| CarPlay entitlement check blocks TestFlight | If parsing fails, check that `codesign --display --entitlements - --xml` returns an XML plist. The verifier reports a missing [CarPlay entitlement](../apps/ios/Jarvis/Jarvis.entitlements) separately for the signed app and its embedded profile. Do not bypass either check. |
| TestFlight upload succeeded but the fix isn't visible | Check the Apple receipt for that build and compare it with the installed version. If availability is unconfirmed, use the authorised [receipt-only check](agent-context.md#testflight-build), not another upload. Availability is not installation or device acceptance. |

## TestFlight feedback (iOS)

The manual [iOS TestFlight feedback](../.github/workflows/ios-crash-logs.yml) workflow fetches both TestFlight screenshot feedback (`betaFeedbackScreenshotSubmissions`) and crash feedback (`betaFeedbackCrashSubmissions`) from the App Store Connect API in one run (`limit` defaults to `20`, optional `since` ISO date or timestamp filters to newer submissions). The log prints metadata, comments, build numbers, screenshot file names and full crashed threads, never signed image URLs, tester emails or tokens.

The owner accepted on 12 December 2026 that screenshots are fetched this way although the repository is public. Downloaded screenshots live in the `testflight-feedback` workflow artifact for one day (`retention-days: 1`) and must never be committed or attached to issues or PRs. **Revisit this before banking screens exist.**

Run the workflow and download the screenshot artifact (when any screenshots were uploaded):

```sh
gh workflow run ios-crash-logs.yml --ref main -f limit=20 -f since=2026-12-12
gh run download <run-id> -n testflight-feedback -D testflight-feedback
```

## Owner session switch

The checked-in `JARVIS_OWNER_SESSION_ENABLED` pin is **true** in [Bicep](../infra/main.bicep). Keep ingress header logging off; Voice carries the session token through `Sec-WebSocket-Protocol`.

- **Incident:** Use authenticated `DELETE /auth/sessions` and check its success and revoked count. If no usable owner token is available, disable the switch through a reviewed change and Deploy.
- **Disable/re-enable:** Change the deployment pin through a reviewed PR and Deploy, not a portal override. Off mode returns 404 on the session routes and a new process attempts one revoke of retained sessions. Check `owner_session.boot_revoke` before turning it back on; a failed attempt needs an authorised retry by restarting the off revision. Off/on overlap can revoke newly minted sessions.
- **Verify:** After enabling, the owner signs in with Entra and checks mint/revoke in the intended client. A web client that cached a 404 may wait before minting again.

## Mail mirror (migration 0159)

- **Switch:** `JARVIS_MAIL_MIRROR_ENABLED` (default off; only the exact `true` mounts, any other value but `false` stops the backend at start-up). While off, the mirror module is not created at all: there is no `/mail/sync/*` (old and current clients get the same 404 as before the mirror existed), no in-process port (PI search and the Mail reader read Gmail exactly as before), no start-up resume, no refresh and no write hook. The ordinary Mail routes, drafts, labels and the Home mail source are unaffected. Migration 0159 still applies at start-up and the tables stay empty. The checked-in [Bicep](../infra/main.bicep) does not set it, so a deploy of this revision leaves the mirror off.
- **Startup:** The backend applies [0159](../db/migrations/0159_mail_sync.sql) before it listens, like every migration, so a revision that reads the tables never serves without them. With the switch on and a database without mirror rows, the start-up resume finds no account, schedules nothing and makes no Gmail call. Deploy alone imports nothing.
- **Activation:** Activation is a separate step from deploy: set `JARVIS_MAIL_MIRROR_ENABLED=true` on the backend revision, in the release owner's chosen order, then start the backend. From then on the first import for an account starts on the first owner-authenticated read that reaches the mirror: any `/mail/sync/*` call from Windows or iPhone, or a PI `mail_search` (Chat and Voice included) that goes through the in-process port. That read makes one Gmail profile call, creates the account's state row and begins the backfill in the background under the shared Gmail quota and cooldown. Windows on `main` probes `/mail/sync/state` when Mail opens, so opening Mail on a Windows build with the mirror starts it. Until the mirror is complete a PI search reads Gmail as before. After the first import every restart resumes the existing mirrors about half a second apart, again under the same quota. Nothing runs for an account Dan has not opened or searched.
- **Check:** `GET /mail/sync/state` shows `phase`, `counts` and `nextAttemptAt`; 404 `not_synced` means the linked mailbox has not been mirrored yet (while the switch is off every `/mail/sync/*` path is a plain 404 without that body), 503 `unavailable` that Google cannot be reached and no mailbox is confirmed.
- **Rollback:** Setting `JARVIS_MAIL_MIRROR_ENABLED=false` (or removing it) and restarting the backend unmounts the mirror and stops its background work; rows stay in SQL and the mirror resumes where it was when the switch goes on again. Rolling back the application is also safe: an older revision ignores the tables. The [down script](../db/migrations/down/0159_mail_sync.sql) drops all nine tables and loses nothing Gmail does not hold; run it only when no revision that reads them is serving, in descending order (0159 before 0158). A relink or revoke takes effect at the next access-token refresh or after a restart; see [Rotate credentials](#rotate-credentials).

## Roll back a deployment

### Backend Container Apps revision

Container Apps sends startup, readiness and liveness probes directly to the backend port. Deploy checks the public `/health` route through ingress. The route confirms the backend is listening after startup and sends `Cache-Control: no-store`. In single-revision mode, Container Apps keeps the previous revision serving until the new one is ready, so verify the serving revision. A later Deploy check can fail after traffic moves.

Even if traffic never moved, the [applied migration ledger](../db/migrations/README.md) must match an unchanged prefix of the target image's migrations by name and checksum. If it does not, roll forward with a compatible image. Preserve applied migrations in the reconciliation PR.

If an unhealthy revision is serving and the known-good revision is compatible, use the backend app from the infrastructure outputs and [`az containerapp revision copy`](https://learn.microsoft.com/en-us/cli/azure/containerapp/revision?view=azure-cli-latest#az-containerapp-revision-copy) with `--from-revision <known-good-revision>`. Verify that the copy is serving, healthy and works for the affected path within the authorised scope. Retain the failed revision and evidence until triage; reconcile through a reviewed PR.

**Task reminder snoozes** ([migration 0143](../db/migrations/0143_reminder_actions.sql)). Keep the schema in place. Older workers skip automatic reminders in the `snoozed` state. Roll forward promptly to a compatible worker. If the rollback lasts beyond 24 hours after the task deadline, the worker marks the snooze expired on roll-forward. The reminder never fires even though the owner received `moved`.

**Large replies** ([migration 0175](../db/migrations/0175_reply_metadata_size.sql)). One ordinary card reply can be enough to make the 0175 down script refuse, and an image from before 0175 cannot start while 0175 is in the ledger. Fix forward, or revert application code in a PR that keeps both 0175 migration files and the ledger row. Never delete or trim replies to make a rollback possible.

**Factory test verdicts** ([migration 0176](../db/migrations/0176_factory_test_verdicts.sql)). Once 0176 is in the ledger, an image from before it cannot start, including a cold start of a previous revision still serving, and the down script refuses while any verdict exists. Dan's private notes exist only in that table: never delete rows or run the down script to make a rollback possible. Fix forward. If the code must go back, revert it in a pull request that **keeps both 0176 migration files**, so the older code starts against the unchanged ledger and ignores the table. A plain revert of the merge removes them and will not start. While reverted, verdicts cannot be sent (iPhone keeps them as not saved) and the [pickup query](#read-factory-test-verdicts) still reads saved ones. After rolling forward, pending rows older than 6 hours are marked `rejected` with their notes kept: list `status IN ('pending', 'rejected')` and ask Dan to answer again where the test is still offered.

**Factory release history** ([migration 0178](../db/migrations/0178_factory_release_timeline.sql)). Once 0178 is in the ledger, an image from before it cannot start. Fix forward. If the code must go back, revert it in a pull request that **keeps both 0178 migration files**, so the older code starts against the unchanged ledger and ignores the two tables. Never run the down script to make a rollback possible: it drops every recorded release and picture, and none of it can be rebuilt. While reverted nothing is recorded. After rolling forward the missing releases stay missing, and the next release of a target whose successful runs were not recorded shows partial contents with no issue count.

**Chat message selection** ([migration 0174](../db/migrations/0174_pi_message_selection.sql)). Before enabling clients that select messages, verify that every older reader and writer has drained, including replicas with zero traffic. Older readers cannot use a selection with a null `item_id`. Older writers can change the finding without refreshing its saved evidence. After a mixed rollout or a code revert with 0174 in place, reopen any affected finding on the current revision and check that Chat and Voice resolve the same item. Prefer a forward fix. An image from before 0174 cannot start while 0174 is in the ledger. To go back:

1. If a message is selected, Dan opens a current finding while the compatible revision still serves. This replaces the message selection. If no valid finding is available, keep the compatible revision and fix forward. Never edit or delete the row manually.
2. Deactivate every revision that accepts message selections, including zero-traffic ones, and verify zero replicas. Keep them stopped: a restart applies 0174 again.
3. Run `SELECT COUNT_BIG(*) FROM dbo.proactive_conversation_context WHERE item_id IS NULL;`. If it is not 0, a message was selected before the drain. Restart the compatible revision and repeat.
4. A code revert that retains the applied migration files can now start. For an image from before 0174, confirm that 0174 is the last applied migration and the remaining ledger matches the target image. Otherwise fix forward. With a backup and Dan's approval, use `revertMigration` to reverse 0174 before starting the older image. There is no packaged command. The down batch refuses any remaining message selection and leaves the ledger and data intact.
5. Verify the serving revision, then open a finding and ask about it in Chat.

### PI worker handover and route rollback

**First image change, before migrations 0161–0173.** The binary format and the active route are separate decisions. The new image can keep running the legacy route. A process started from the old image ignores route pauses and the worker token, even with no ingress. Migration 0164 can reject its deadline-only writes immediately. Matching deadlines and foreign closures can still pass that check. A cold start of the older image rejects the longer migration ledger. Ordinary overlapping revision deployment is unsafe for this first change.

1. Schedule the change outside morning and evening look windows. Follow the [interactive Google drain](#first-deployment-of-the-interactive-google-write-ledger) too. Before admitting the migrating image, stop new scheduled, manual, event, reflection, Inbox, rehearsal and outbox work. Use an outgoing revision with `JARVIS_PROACTIVE_ENABLED=false` and the **existing** migration list if Chat must continue during maintenance. Drain outstanding work on the original worker. Deactivate every PI-enabled old revision and job, including zero-traffic replicas, and verify zero old replicas, jobs and active connections through the control plane. Prevent restart or autoscaling of those revisions. Do not rely on an ingress change, a route pause, or a switch in the app. If an old worker cannot be proved stopped, hold the migration.

   **Freeze infrastructure deployments while proactive work is disabled.** [Bicep](../infra/main.bicep) sets `JARVIS_PROACTIVE_ENABLED=true`, so Deploy or a manual Bicep run turns it back on. Hold those runs, including merges to `main` that trigger Deploy, until proactive work is meant to run again.
2. Run these read-only counts before schema application, then again after the longest remaining lease. Use the authorized database for this deployment. Require no running work, no live claims and no pending dispatch. Investigate expired running rows and ambiguous writes. A nonempty queue may safely remain only after reconciliation. Keep counts and revision identities in the release evidence, never personal content.

```sql
DECLARE @now datetime2(7) = SYSUTCDATETIME();
SELECT COUNT_BIG(*) AS running, COUNT_BIG(CASE WHEN lease_until <= @now THEN 1 END) AS expired
FROM dbo.proactive_runs WHERE status = 'running';
SELECT COUNT_BIG(*) AS pending,
  COUNT_BIG(CASE WHEN claimed_until > @now THEN 1 END) AS leased,
  COUNT_BIG(CASE WHEN attempts = 0 THEN 1 END) AS zero_attempts,
  COUNT_BIG(CASE WHEN retry_at > @now THEN 1 END) AS deferred
FROM dbo.proactive_events WHERE processed_at IS NULL;
SELECT certainty, IIF(message_id IS NULL, 0, 1) AS delivered, COUNT_BIG(*) AS receipts,
  COUNT_BIG(CASE WHEN lease_until > @now THEN 1 END) AS live_delivery_claims,
  COUNT_BIG(CASE WHEN source_event_id IS NULL THEN 1 END) AS missing_source
FROM dbo.pi_action_receipts AS r
WHERE certainty <> 'failed' AND (message_id IS NULL OR certainty = 'unconfirmed' OR EXISTS (
  SELECT 1 FROM dbo.proactive_events e WHERE e.owner_object_id = r.owner_object_id
    AND e.processed_at IS NULL AND (e.id = r.source_event_id
      OR (r.source_event_id IS NULL AND e.received_at <= r.created_at
        AND (e.not_before_at IS NULL OR e.not_before_at <= r.created_at
          OR JSON_VALUE(CASE WHEN ISJSON(e.detail_json) = 1 THEN e.detail_json ELSE N'{}' END, '$.digest') = N'true')))))
GROUP BY certainty, IIF(message_id IS NULL, 0, 1);
```

3. Match all retained work, including deferred zero-attempt rows, against prior confirmed, reported and unconfirmed effects. A scheduled sweep can take a digest before its deadline. Include digests received before or at the receipt time even if their deadline is later. For ordinary events a future eligibility time still excludes an unlinked receipt. Check the original system for each unresolved effect, including delivered receipts, missing source IDs and interrupted work with no receipt. A delivered message proves only delivery. Preserve the existing report outbox and history. If the effect happened, reconcile only that work as complete. If absence is proved, authorize a single corrected retry tied to that source. If unsure, keep the work isolated and visible for reconciliation. Never clear a lease or classify ambiguity as failure to force replay. Any repair of stored production data is a separate authorized operation.
4. Only after verifying cessation, apply the new image with PI disabled, verify the migration ledger through 0173 and run the counts again. Verify the 0164 check is enabled and trusted, and no PI worker is live. Confirm the role of any previous route setting before enabling the one compatible PI worker. Preserve every existing model, instruction, agent resource, conversation and receipt. Confirm the worker actually runs legacy first. Check for overdue scheduled work and verify the next due briefing instead of manually replaying a time slot.

```sql
SELECT is_disabled, is_not_trusted FROM sys.check_constraints
WHERE name = 'CK_proactive_events_claim_format';
SELECT COUNT_BIG(*) AS active_workers FROM dbo.pi_worker WHERE lease_until > SYSUTCDATETIME();
SELECT COUNT_BIG(*) AS unresolved FROM dbo.proactive_events WHERE outcome = 'legacy effect needs reconciliation';
SELECT inbox_review, COUNT_BIG(*) AS reviews,
  COUNT_BIG(CASE WHEN inbox_review_claim IS NOT NULL OR inbox_review = 'started' THEN 1 END) AS started
FROM dbo.pi_message WHERE inbox_review IS NOT NULL GROUP BY inbox_review;
```

**Changing routes on the compatible image.** The release owner runs the [operator command](../apps/backend/src/pi/brain/route-cli.ts) inside the serving container. There is no public switch endpoint. Use the epoch returned by status. With no saved PI selection, supply the explicitly chosen deployment and effort once as two extra arguments to `direct`. An existing selection is never replaced by that command. Running status reads settings and counts without running migrations or inference.

```sh
node dist/pi/brain/route-cli.js status
node dist/pi/brain/route-cli.js direct <current-epoch>
node dist/pi/brain/route-cli.js status
```

The command pauses new claims, waits for the shared worker including Inbox and reflection, running looks and event leases, then rechecks the saved value, deployment, effort, pricing, Responses and Chat Completions capability before the guarded write. Require success and readback of the new route and epoch. After any lost response, inspect status first. On a pause, rerun toward the target to finish or toward its source to cancel. A conflicting command must reread state. A blocked or stale command is never evidence of a switch.

Use the owner-only `GET /proactive/events/explain?reconciliation=required` for ambiguous event IDs, sources and times. Check the receipt in Chat and compare the actual source record before correcting only a verified omission in Chat. The closed event remains as historical evidence. Re-enqueuing the identical input cannot restart it. For an older receipt with no source ID, the event must have arrived and reached its earliest possible claim time by receipt creation. A later retry deadline or zero attempts cannot rule it out.

Before binary rollback inspect `dbo.pi_wake_work` against the original action receipts and delivery hashes. Check unfinished judgments and missing or uncertain receipts separately. Keep the table and both ledgers for route rollback. Migrations 0173 and 0172 refuse reversal while references remain. Verify per-version assessments separately from batch completion and notices. A missing message needs its original receipt check and source-led retry. A missing action outcome requires reconciliation. Never replay an effect from the absence of a receipt.

For the monthly cap, read `dbo.pi_budget_spend` with settled batch actuals taking precedence. A row in `dbo.pi_spend_pending` with a NULL estimate holds money for an unknown outcome. Reconcile it against provider evidence before any authorized correction. A non-NULL estimate is an incurred charge already counted in both views. Startup retries posting the same run without invoking a model. Each Inbox model call uses its own usage event ID as the turn reservation ID (0171). Include outstanding Home and batch reservations when checking remaining capacity. Rehearsal totals include unresolved holds and identify them separately. Never add pending rows to the budget view again, clear holds to unblock inference or downgrade with outstanding spend.

Confirm one owner, one briefing and one Inbox review. Pending reviews resume without resending a greeting or repeating a wake. Check both greeting records and successful runs without greetings (0169), including Check now. Never downgrade while a run review is outstanding. Route status shows `inboxReviews.pending`, `inboxReviews.held` and `inboxReviews.started`. A known pre-execution failure keeps the review pending. After three deferrals it stays held for operator reconciliation. Check the deployment, budget, Inbox and actual source before a targeted correction. After a drain, check outstanding claims against the original run, Inbox cards, nudge state and edits. A started claim includes earlier 0165 rows and 0167 rows with a claim UUID. A callback may or may not have run. Never clear a token or replay a greeting to force a review. Reconcile only an observed missing item through its ordinary owner action, retaining the original evidence. Verify actual served deployment and usage for screening, wake, reflection and Inbox, plus a managed Chat turn on the same conversation. Change PI from one client and verify Chat is unchanged on the other, then reverse roles and repeat after restart. Separate message storage, outbox acceptance and phone delivery. Stop on duplicates, missing work, wrong serving model or unsupported pricing.

**Accounting check.** Rehearsals report the selected route, verified cost or unverified status, and a separate total against the cap. A synthetic Terra example with 1,000 input and 100 output tokens, 600 reads and 100 writes costs 0.006403 DKK before SQL rounding. For a screening at that price followed by a wake without cache evidence, expect 0.0064 DKK reported and 0.016450 DKK against the SQL monthly cap (0.0064 plus the 0.010050 reserve). The general Usage export for a wake does not include that screening. A settled batch takes priority over an override. A replay must not increment either total.

**Route rollback.** Run `node dist/pi/brain/route-cli.js legacy <current-epoch>` on this same binary, then read status and verify a newer legacy epoch, direct work drained and no second owner. Recheck retained events, actions, outreach and greeting, then verify Chat and both saved choices after restart. Keep all migrations, the compatible image and legacy resources. For an image issue roll forward with a compatible repair. Never start a pre-fence worker against the newer ledger or remove schema as a route rollback. A future format downgrade requires a separately reviewed reverse outage, zero live and expired identified claims, full effect and review reconciliation and a matching migration ledger before any old worker starts.

**GPT-Live 1.2 usage** ([migration 0158](../db/migrations/0158_live_voice_calls.sql)). Keep the table in place: its rows are the only record of the seconds the provider reported and of whether each session was confirmed closed, and the down script refuses (error 51158) while any exists. A revision from before 0158 ignores the table and records no Live calls, so those calls are missing from the Usage report until you roll forward. Rolling forward needs nothing else: the new revision applies any pending migration before it listens. If the Live table cannot be read at runtime, `GET /usage` still answers with everything else and `liveUsageUnavailable: true`, and `usage.live_unavailable` is logged; that is unknown Live usage, not zero.

### Coding runner rollout and rollback

[Runner deploy](../.github/workflows/runner-deploy.yml) ensures the private `runner-metadata` container via ARM, grants container-scoped `Storage Blob Data Contributor` on that container, verifies every runner agent's probe `codex_models_digest` matches the built image's `/opt/cli/codex-models.json`, and publishes `runner-metadata/codex-models.json` with a bounded 180-second retry for newly granted RBAC propagation. Publication does not depend on whether `Deploy` or `Runner deploy` runs first, and the backend uses no static Codex model fallback and does not cache failed metadata reads.

When `JARVIS_FACTORY_SANDBOX_ENABLED=true` the backend reads `runner-metadata/sandbox-codex-models.json`, and a `404` there (`options.codexSource.reason: 'not_published'`) means the sandbox catalogue was never published or was removed. Never copy the Foundry `codex-models.json` into the sandbox blob or add a model list to the backend: the sandbox workers run a different image. Recover by re-running [Factory runtime](../.github/workflows/factory-runtime.yml) from the exact accepted `main` SHA with `activate=true`. `cutover.py` publishes the blob only when that run has a passed, cleaned-up qualification with five overlapping workers whose `codex_models_digest` matches the image catalogue, the latest `Deploy` on `main` succeeded for that SHA, and the backend image matches it; it publishes before it switches the sandbox variables. Check the run's `sandbox-codex-models.json` artifact, the cutover step and `az storage blob show` on the container before choosing the cause. The urgent operator path in step 1 below applies to the sandbox blob with the active sandbox image digest.

When rolling back a Foundry coding runner agent to a previous version (or rolling back a managed Factory sandbox image once active), restoring the earlier runner image alone leaves the newer `runner-metadata/codex-models.json` (or `runner-metadata/sandbox-codex-models.json`) published, which would let Settings or Factory select models or reasoning levels absent from the restored image. After restoring the previous runner version:

1. Republish the matching catalogue from the restored image — either by running [Runner deploy](../.github/workflows/runner-deploy.yml) from the reverted `main` commit (preferred), or for urgent operator recovery by extracting `/opt/cli/codex-models.json` from the restored image digest, confirming its SHA-256 matches the restored agent's probe `codex_models_digest`, setting `"runnerDigest": "sha256:<digest>"` and `"publishedAt"`, and uploading it to `runner-metadata/codex-models.json` (or `runner-metadata/sandbox-codex-models.json` for an active managed sandbox) with `az storage blob upload --auth-mode login --overwrite true`.
2. Verify `GET /settings?fresh=1` advertises only the restored image's Codex models and efforts.

### Foundry version

Determine which path is affected before changing a pin. Normal Chat and Voice tool calls use the Foundry prompt agent `jarvis-pi`, while Voice connects directly to the GA Azure OpenAI Realtime deployment `gpt-realtime-2.1` (`OpenAI`, `2026-07-07`) via `JARVIS_VOICE_DEPLOYMENT_NAME` and streams shared 24 kHz PCM audio to the separate Microsoft `MAI-Transcribe-2-Streaming` (`Microsoft`, `2026-08-06`) transcription-only WebSocket via `JARVIS_VOICE_TRANSCRIPTION_MODEL` (never the isolated hosted `jarvis` agent, no dual ASR or fallback). Deploy runs `infra/main.bicep` before cutover, provisioning both deployments without deleting live resources and preserving any existing `JARVIS_VOICE_AGENT_NAME` and `JARVIS_VOICE_STARTUP_GREETING` Container App settings so an older image or rollback revision keeps working. Use the [ownership rules](architecture.md#foundry-agent-and-voice-deployment) and the [readback procedure](agent-context.md#verify-the-live-agents-read-only). A `jarvis-pi` version rollback is an owner operation: pin the known-good version, verify what is serving and preserve `KEEP THIS BLOCK`. Do not change Active concurrently with Deploy, delete the affected version or infer that existing sessions restarted. If the problem is code-owned, reconcile the source through a PR. To roll back backend Voice startup greeting, set `"backendStartupGreeting": false` in [voice-definition.json](../agents/pi/voice-definition.json) through a normal `main` PR so Deploy writes `JARVIS_VOICE_STARTUP_GREETING=false`.

Experimental Live 1.2 trial (off unless set): `JARVIS_LIVE_TRIAL_DEPLOYMENT` (the Live deployment name) and `JARVIS_LIVE_TRIAL_BACKEND_DEPLOYMENT` (a Responses deployment) must be set together with `FOUNDRY_PROJECT_ENDPOINT`, and neither may be `gpt-realtime-2.1`. Only then does the backend add `/voice/live`; unset them to remove it, and `/voice` is never affected. Neither deployment is provisioned by Bicep, and setting or removing them is an owner production write that Deploy keeps: `deploy_bicep.sh` reads the pair from the running backend app and re-applies it only when both are set, so an ordinary Deploy neither drops an explicit opt-in nor enables an environment without one, and a half-set, malformed or `gpt-realtime-2.1` pair fails Deploy instead of being dropped. Use `gpt-6-luna` (Bicep-deployed, a Responses deployment, the one OpenAI's own GPT-Live example names; `gpt-6.1-terra` is equivalent) as the backend deployment. The backend's managed identity holds Cognitive Services User and Contributor on the account (confirmed by the owner); whether those let it call Live is unverified, because the trial asks for the credential scope Microsoft Learn names for GPT-Live (`https://cognitiveservices.azure.com/.default`), not Realtime's. Live may bill per call and the scope, the endpoint and the spoken transcript rule are unverified until one real call, so a first call is Dan's deliberate test. In the initial trial a spoken Live request is stored as Dan's words, and PI's confirmed answer is stored once behind it as a Jarvis message (`voice.live_entry.answer_stored`: `stored`, `failed`, or `grant_ended` when the call ended first; a failed, stopped or replaced turn stores none, and the line is what PI answered, never proof that Live said it or Dan heard it), as a typed press and its answer are, and a typed answer is also written to Live once as context with no delegation, which Foundry documents as spoken only for a client delegation: on Dan's first real call three such answers were stored and never audible, so read them in Chat, and the `typed_handoff` and `typed_speech` rows show only what Foundry accepted and whether the model spoke after it, never that it was heard. Live answers `ask_jarvis` only: no corrections, vision or navigation. End every Live call by hand (`jarvis.live.end`): Live has none of the ordinary `/voice` timers (10 minutes idle, 30 minutes maximum) and no cutoff of its own, and `jarvis.live.ended` is only the host's word, so a close needs its own confirmation: only Foundry's `session.closed` confirms that the provider closed the session (log `voice.live_entry.session_closed` or `orphan_closed`). Foundry documents no call that reads, lists or deletes a Live session, so a refused or silent attach is "unknown", never "closed", and any attach to an old session would itself be a provider call, so the backend never probes one. On the first two real iPhone calls Azure `RealtimeUsageTime` rose by 216 s and 46 s, in line with the call lengths, while the backend logged each close `orphan_unconfirmed`: that was a consistency check, not a confirmation. A close that Foundry does not confirm is retried a bounded number of times, on the existing reattach delays (250 ms, 1 s, 3 s: four attempts, no new limit), and then logged `orphan_unconfirmed` with `why`, `httpStatus` and `attempts`. The retries add diagnostics and a further chance to receive `session.closed`; they promise no faster closure, and End does not wait for them. After a call, check the `voice.live_entry.*` rows (`sideband` `dropped`, `epoch_ended`, `session_closed`, `orphan_*`) for a `session_closed` or `orphan_closed`; without one, closure is unknown. `session_closed` `seconds` and `session_usage` `seconds` are the provider-reported duration, and `callSeconds` is what the host measured. Neither the presence nor the absence of a `session_usage` row says whether the session is running or stopped. Azure Monitor `RealtimeUsageTime` on the Live deployment (a supported, free, read-only, delayed aggregate that cannot name a session) is a cross-check against those durations only: a matching rise, or no rise, neither confirms closure nor shows whether billing continued or stopped, and concurrent Live calls and the 15 second WebRTC minimum blur it. Foundry reports a session that ended because the device closed its own peer connection as `remote_hangup`; the sideband `session.close` is the backend's own, and it is not the only way a session ends. The backend keeps no list of unconfirmed sessions across a restart or a later call. Provider-reported durations are logged and also recorded once per provider session (migration 0158), so the Usage report shows them as `liveUsage` with an unverified cost and a confirmed or unconfirmed closure; a Live call still writes no `dbo.usage` row (its conversation is a voice channel, but `endSession` gets neither `providerVoiceSeconds` nor the wall-clock fallback). Roll out by setting the two variables on one revision, making the one call, then reading the `voice.live_entry.*` rows in [the log guide](reference/logs.md); unsetting both removes the route, and that is the off switch a later Deploy preserves.

## X reset alerts

Use an X developer app with [Filtered Stream access](https://docs.x.com/x-api/posts/filtered-stream/quickstart). For on-demand research the same app also needs recent-search access. Research reads use one page of up to ten posts and share the X balance with the stream. Monthly usage attributes first reads made by search to `research:recent`. Store its app-only bearer token as `x-tibo-stream-bearer-token` in the backend’s configured Key Vault. The backend reads the secret on connection and retries while it is missing. A replacement version takes effect on reconnect. Keep the backend awake for live coverage.

Dedicate the app’s stream rules to Jarvis. Edit handles, interests, delivery and pause state in **Proactive → People and topics on X**. The backend requests post fields plus `expansions=referenced_tweets.id` (for quoted post text on quote-posts) and reconciles its managed rules with those settings: one rule per saved person (their own posts and quotes, no reposts or replies) and word rules for topics without a handle. The built-in Tibo watch keeps a narrow rule for reset replies when expanded to other news. Check the X source switch, Background PI switch, pause, active watch and destination before investigating a missing alert. Only Critical confirmed resets use the direct receipt. Downgrades go through PI. If diagnostics show `mixed_rules`, check for other rules on the developer app. X bills for [resources returned](https://docs.x.com/x-api/getting-started/pricing), including every post from a saved person that PI then leaves quiet, every expanded post in `includes.tweets` (quoted posts and replied-to parents) and any undelivered posts returned on a catch-up search page (`watch:quoted` in `dbo.x_watch_reads`). The estimate covers recorded reads at $0.005 each. The developer console provides the actual bill.

The owner setting `global.xDailyPostCap` (default 100 posts per UTC day, at most $0.50 a day or about $15.50 a month at the estimate; 0 to 1000) caps what the stream receives. It counts the unique post IDs read that UTC day, stream, gap catch-up, expanded quotes and search together. At the cap the stream disconnects, the X row and `proactive.tibo_stream` say `daily_cap_reached` / `daily_cap`, and it reconnects at the next UTC midnight. The cap has no iPhone control yet: ask Jarvis in Chat to change it (`update_settings`), or use `PATCH /proactive/settings` with `{ xDailyPostCap, expectedXDailyPostCap }`; a raised cap reconnects at once. `/proactive/status` shows `xDailyPosts`. A few posts already in flight when the cap is reached can still arrive and are billed. search_x is not stopped by the cap, so X searches in Home checks count toward it and can bring the stream to it sooner.

The X row under Proactive Sources reads the current stream state without making an X request. PI reads the stored `x` source status. Compare [stream events](reference/logs.md) by revision. The replacement polls every two seconds and repeats the handover request during its first minute. The holder closes and checkpoints on its next renewal or shutdown. The first rollout from a version without a lease waits for the shutdown checkpoint or expiry of a legacy heartbeat (150 seconds since its last write). A released worker stays available for rollback and no longer asks another holder to yield.

For a 429, check the endpoint, refusal and delay. Only an explicit `TooManyConnections` on the stream with no exhaustion signal takes the short backoff (5, 10, 20, 40 seconds then exponential up to 320 seconds, respecting Retry-After). Request limits and ambiguous refusals wait for the later of provider reset, Retry-After and local rate backoff. `retry_capped` reports a provider or stored deadline shortened to 15 minutes. A gap of at least 15 seconds starts one catch-up after indexing, bounded to 4 hours, 20 primary posts, 25 queries and the daily cap. `catchup_aborted` keeps the gap, including after exhausted post-storage retries. `catchup_failed` reports stale coverage. Check `catchup_truncated` and `catchup_cap` for incomplete coverage.

For `credits_required`, check the X developer app balance. For `access_denied`, check the token and stream entitlement. `received_reset` identifies a Tibo reset and `received_post` identifies another post queued for PI. Check the SQL receipt by post ID and match it to the PI event and decision. The retry queue holds metadata only. Other posts create an Inbox item only when PI delivers a finding. The selected notification option also creates a chat message and a notification outbox entry. Check APNs acceptance separately. Tibo reset alerts deliver immediately. Gaps longer than 4 hours or exceeding 20 missed posts can still leave older news unseen, and events already queued before a restart lose their in-memory post text after restart unless caught up on reconnect.

## Rotate credentials

- **GitHub App key:** Generate a replacement while the old key still works. Write the PEM to the `github-app-private-key` Key Vault secret from a protected temporary file, verify metadata and one authorised App-backed operation, then retire the old key and remove the temporary file. The key never goes to a sandbox.
- **GitHub webhook secret:** Write `github-app-webhook-secret` from a protected file, set the matching value in the GitHub App, and restart the backend to clear its cache. In Recent Deliveries, redeliver failures from the rotation window and verify their 2xx responses. Preserve the webhook URL and subscribed events.
- **Apple Maps key:** Create a replacement key with MapKit JS for the same Maps ID, write it to `apple-maps-private-key` and its ID to `apple-maps-key-id`, restart the backend revision, check one server route in Chat, then revoke the old key. See the [setup](../infra/README.md#apple-maps-server-setup).
- **Codex login:** Only re-seed when Settings reports **Action needed** and no Codex task or renewal is running. Use the Jarvis-only `CODEX_HOME`, not the operator's login. Write the resulting `auth.json` to `codex-login`, remove the temporary copy and let scheduled renewal verify health before starting another task.
- **Google account or refresh token (relink):** Write `google-refresh-token` (and the client secrets only if they changed) from a protected file. The backend keeps its Google access token in memory for up to an hour (the lifetime Google returns, minus one minute) and reads Key Vault only when that token ends, so Mail, PI, Chat, Voice and Home keep reading the previous account until then. To make the change take effect now, restart the backend revision after the write; a restart clears the cache and the next read uses the new grant. Verify with the new account's `GET /mail/sync/state` (it answers `not_synced` until its mailbox is mirrored, never the old account's mail). While Google cannot be reached after a restart, the Mail mirror answers 503 `unavailable` and nothing is served. A refused grant (`invalid_grant`) answers 403 `reconnect` and raises the `credential_expiry` alert. Old accounts' mirror rows stay in SQL until a retention follow-up removes them; they are never served for the linked account.

For a Key Vault update, use the file form of `az keyvault secret set` with the configured vault and `--output none`. Never pass a raw value on the command line or print secret readback. [Infrastructure setup](../infra/README.md) owns configuration names.

## Recover a crashed task

Wait for **Needs attention** and inspect the Factory timeline and task branch. **Recover** starts a fresh session using the recorded branch, request and bounded history; uncommitted sandbox files are not restored. Verify actual branch and PR state before calling the work Done. Do not create a duplicate task or edit its SQL state directly.

## Use the sleep switch

Chat and Voice can read, sleep or wake the Jarvis backend with `backend_sleep`. Sleep sets the minimum to zero so idle replicas can scale down. Wake keeps one replica warm and can incur costs. Read the switch to verify the setting. Revision restart and rollback use the existing operator and release procedures.

Sleep is refused while tasks are Ready, Running or PauseRequested. Finish or cancel via the supported control. On wake, wait for backend and SQL readiness instead of repeating a write. Do not scale the backend directly while using the switch.

## Read Factory test verdicts

How one Orchestrator picks up Dan's Approve and Failed, also after a restart. SQL, GitHub and Developer threads are not one transaction, so check what exists before doing or repeating a step.

The hourly Factory loop only alerts that Orchestrator: about `test-failed` issues, and about every approval that is not yet delivered and closed, picked up or not. It never reads notes, assigns, comments or changes labels on them.

### 1. Find and verify

On every triage and resume, list open **and closed** issues in each active project's repository:

```sh
gh issue list -R OWNER/REPO --state all --label test-failed --limit 200
gh issue list -R OWNER/REPO --state all --label test-approved --limit 200
```

Read each issue's timeline (`gh api repos/OWNER/REPO/issues/NUMBER/timeline --paginate`) and run this read-only query through the production backend container's SQL identity. It leaves the private note out:

```sql
SELECT p.repo, v.issue_number, LOWER(CONVERT(char(36), v.request_id)) AS request_id, v.status, v.superseded_at,
  v.revision, v.verdict, v.reasons, v.build, IIF(v.note IS NULL, 0, 1) AS has_note
FROM dbo.factory_test_verdicts v JOIN dbo.projects p ON p.id = v.project_id
WHERE v.issue_number IN (0) -- the listed issue numbers
ORDER BY p.repo, v.issue_number, v.completed_at DESC, v.created_at DESC;
```

A label, public text or alert authorizes nothing. A verdict is current only when all of these hold:

- It is the first `done` row for that repository and issue, its `superseded_at` is empty, and it matches the label.
- A `[bot]` comment ends with `<!-- jarvis-test-verdict:REQUEST_ID -->` for that row, and no later `[bot]` comment has a verdict marker.
- After that comment there is no owner line starting `Try:`, `Expect:` or `Build:`, and `awaiting-test` was not added.

Otherwise do not assign, merge or acknowledge:

| Found | Do |
| --- | --- |
| SQL or GitHub unreachable | Keep the labels and check at the next triage. |
| `pending` row | Wait. The backend retries while the test is unchanged and gives up after 30 attempts or 6 hours. |
| `rejected` row, or a comment or label with no matching row | Report it. Ask Dan to answer again where the test is still offered. |
| A newer test request, or `superseded_at` set | Remove the old label only if there is no newer verdict comment. Tell Dan if a failure was never picked up. |

### 2. Handle what is missing

Look first for the pickup comment, `<!-- jarvis-test-pickup:REQUEST_ID -->` in a comment by the repository owner, and for a Developer who already has the work (search threads for the request ID; check the claim). Never assign a second Developer or post a second pickup comment.

| Interrupted | Resume |
| --- | --- |
| Developer has it, no pickup comment | Check that the note arrived, then continue at step 4. |
| Pickup comment, label still on | Failed: check that a Developer has the note, then step 5. Approved: check delivery only. |

**Failed**

1. Reopen the issue if it is closed.
2. Assign one Developer (`CopilotLocal`), or use the one who holds the issue. Put the issue number and request ID in the brief and title.
3. Hand over the reasons and, when `has_note` is 1, the note privately: `SELECT note FROM dbo.factory_test_verdicts WHERE request_id = 'REQUEST_ID';`. Check that the Developer received them.
4. Post the pickup comment.
5. Verify again. If the verdict is still current, remove `test-failed`.

**Approved**

1. Post the pickup comment with the row's `build` (or "not recorded") and the next step. Nothing merges automatically; merge only when the gates are met.
2. A pickup comment does not finish an approval. Keep `test-approved` and follow it until delivery is verified and the issue is closed. Reopen an issue closed before delivery.
3. Verify delivery of the change that was tested, on every surface the issue names: it is in `main` and released there. A server deployment or a `Refs` pull request alone never shows that an app shipped.
4. Verify again, close the issue as completed and remove the label. Factory, Chat and Voice show it done only once it is closed; for an app they also say its release is not independently confirmed, and they keep it out of done while a pull request with its change is still open.
5. If the change shipped apart from a pull request that stays open, or through one that does not name the issue, post a release receipt.

#### Release receipt

Post it as the repository owner, only after step 3. Factory, Chat and Voice read it; without one an open pull request that names the issue keeps holding it.

```md
<!-- jarvis-delivery-receipt -->
Delivered iphone: #3031
Delivered windows: #3030
Not part of this approval: #2888
```

- One `Delivered <device>:` line for **every** device in the issue's `area:` labels (`iphone`, `windows`, `watch`, `backend`, `other`), naming pull requests merged into `main` with code. A missing device voids the receipt.
- `Not part of this approval:` lists each pull request that names the issue and holds nothing of the approved change. Check all of them, not only the one Factory shows. Anything approved that is still only in one of them means: post no receipt. One that closes the issue (`Closes #N`) cannot be set aside.
- Other lines are free text. No `Build:` lines. Lists are `#N, #M`, 20 pull requests at most.
- Adding the `awaiting-test`, `test-approved` or `test-failed` label, a new verdict comment or reopening the issue after the receipt voids it; post it again. To withdraw it, delete the comment; to correct it, post a new one. Factory reads either within 15 minutes.

Pickup comments never contain `Try:`, `Expect:` or `Build:` lines:

```md
<!-- jarvis-test-pickup:REQUEST_ID -->
Failed test picked up. A local Developer has it.
```

```md
<!-- jarvis-test-pickup:REQUEST_ID -->
Approval recorded. Tested build: BUILD. Next: NEXT STEP.
```

### Recovery and privacy

- After a lost response from an assignment, comment or label change, reread first and repeat only what is missing.
- After removing a label, reread. If a newer verdict comment arrived meanwhile, add that verdict's label back.
- On these issues, start a line with `Try:`, `Expect:` or `Build:` only to request a new test. Finish the old verdict and remove its label first.
- Keep the note and other private data out of issues, pull requests, commits, files, logs and status replies.

## Temporary SQL firewall access for an operator

Use Entra access through the authorised administrator group. If needed, add a temporary rule for only the operator's current public IP, then remove and verify removal. Do not broaden the Bicep-managed Azure services rule or add password auth.

## Restore the database to a temporary copy

Choose an available UTC point in the configured retention window. Use the [Azure SQL point-in-time restore procedure](https://learn.microsoft.com/en-us/azure/azure-sql/database/recovery-using-backups?view=azuresql) to restore to a new database, never over production. Verify the required schema and records with scoped access. Recover only the needed rows with an approved, reviewed script; clean up the copy and temporary access afterwards. Row-count agreement is not application recovery. Check retention and redundancy on the target before planning a regional recovery.
