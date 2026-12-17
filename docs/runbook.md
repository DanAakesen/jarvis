# Operations runbook

For the owner or an authorised operator. Look up the intended resources in the infrastructure deployment's outputs. Do not copy secret values, live content or environment identifiers into the repository or a PR.

## Deploy

1. Follow [exact-tree PR qualification](agent-context.md#merge-and-release-procedure). [Deploy](../.github/workflows/deploy.yml) runs on `main` for production inputs, including `docs/features.md`, but not for ordinary docs. Do not trigger it to validate a docs PR.
2. List `main` runs with `gh run list --workflow deploy.yml --branch main`. In `release-evidence-<attempt>`, follow `qualification` to the CI receipt and compare the tested and release trees. Check `superseded` and each component's state and source. An `applied` backend can use an existing image if PI configuration changed; check the backend job separately for an image rebuild. `checks.pi-agent` and `checks.smoke` cover provisioning and deterministic readiness, not live conversations. `accepted: true` can still mean `checks.acceptance: skipped`. After a failed or partial rollout, verify the serving revision; the receipt can lag a traffic switch. A docs merge does not replace the production receipt.
3. [Runner deploy](../.github/workflows/runner-deploy.yml) is separate and uses the configured successful infrastructure deployment. It shares production deployment concurrency; do not start a competing out-of-band release.
4. Use [PLAN.md](../PLAN.md) for delivery state and the [TestFlight procedure](agent-context.md#testflight-build) for a signed build. Readiness, signed upload, Apple processing and device acceptance are separate. Live provider or notification probes require explicit approval.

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
| Monthly Azure budget warning looks wrong | Compare dated ActualCost rows for the budget’s resource group and currency from the first of the UTC month. The budget resource’s currentSpend field has no spend date. The app checks 1 to 3 minutes after every server start and every six hours, waits and tries again when Azure answers 429, and records one confirmed threshold per month. Each check logs [`budget_alert.checked` or `budget_alert.check_failed`](reference/logs.md#backend-log-reader); a failure names the step that failed. |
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

## Roll back a deployment

### Backend Container Apps revision

Container Apps sends startup, readiness and liveness probes directly to the backend port. Deploy checks the public `/health` route through ingress. The route confirms the backend is listening after startup and sends `Cache-Control: no-store`. In single-revision mode, Container Apps keeps the previous revision serving until the new one is ready, so verify the serving revision. A later Deploy check can fail after traffic moves.

Even if traffic never moved, the [applied migration ledger](../db/migrations/README.md) must match an unchanged prefix of the target image's migrations by name and checksum. If it does not, roll forward with a compatible image. Preserve applied migrations in the reconciliation PR.

If an unhealthy revision is serving and the known-good revision is compatible, use the backend app from the infrastructure outputs and [`az containerapp revision copy`](https://learn.microsoft.com/en-us/cli/azure/containerapp/revision?view=azure-cli-latest#az-containerapp-revision-copy) with `--from-revision <known-good-revision>`. Verify that the copy is serving, healthy and works for the affected path within the authorised scope. Retain the failed revision and evidence until triage; reconcile through a reviewed PR.

**Task reminder snoozes** ([migration 0143](../db/migrations/0143_reminder_actions.sql)). Keep the schema in place. Older workers skip automatic reminders in the `snoozed` state. Roll forward promptly to a compatible worker. If the rollback lasts beyond 24 hours after the task deadline, the worker marks the snooze expired on roll-forward. The reminder never fires even though the owner received `moved`.

### Coding runner rollout and rollback

[Runner deploy](../.github/workflows/runner-deploy.yml) ensures the private `runner-metadata` container via ARM, grants container-scoped `Storage Blob Data Contributor` on that container, verifies every runner agent's probe `codex_models_digest` matches the built image's `/opt/cli/codex-models.json`, and publishes `runner-metadata/codex-models.json` with a bounded 180-second retry for newly granted RBAC propagation. Publication does not depend on whether `Deploy` or `Runner deploy` runs first, and the backend uses no static Codex model fallback and does not cache failed metadata reads.

When `JARVIS_FACTORY_SANDBOX_ENABLED=true` the backend reads `runner-metadata/sandbox-codex-models.json`, and a `404` there (`options.codexSource.reason: 'not_published'`) means the sandbox catalogue was never published or was removed. Never copy the Foundry `codex-models.json` into the sandbox blob or add a model list to the backend: the sandbox workers run a different image. Recover by re-running [Factory runtime](../.github/workflows/factory-runtime.yml) from the exact accepted `main` SHA with `activate=true`. `cutover.py` publishes the blob only when that run has a passed, cleaned-up qualification with five overlapping workers whose `codex_models_digest` matches the image catalogue, the latest `Deploy` on `main` succeeded for that SHA, and the backend image matches it; it publishes before it switches the sandbox variables. Check the run's `sandbox-codex-models.json` artifact, the cutover step and `az storage blob show` on the container before choosing the cause. The urgent operator path in step 1 below applies to the sandbox blob with the active sandbox image digest.

When rolling back a Foundry coding runner agent to a previous version (or rolling back a managed Factory sandbox image once active), restoring the earlier runner image alone leaves the newer `runner-metadata/codex-models.json` (or `runner-metadata/sandbox-codex-models.json`) published, which would let Settings or Factory select models or reasoning levels absent from the restored image. After restoring the previous runner version:

1. Republish the matching catalogue from the restored image — either by running [Runner deploy](../.github/workflows/runner-deploy.yml) from the reverted `main` commit (preferred), or for urgent operator recovery by extracting `/opt/cli/codex-models.json` from the restored image digest, confirming its SHA-256 matches the restored agent's probe `codex_models_digest`, setting `"runnerDigest": "sha256:<digest>"` and `"publishedAt"`, and uploading it to `runner-metadata/codex-models.json` (or `runner-metadata/sandbox-codex-models.json` for an active managed sandbox) with `az storage blob upload --auth-mode login --overwrite true`.
2. Verify `GET /settings?fresh=1` advertises only the restored image's Codex models and efforts.

### Foundry version

Determine which path is affected before changing a pin. Normal Chat and Voice tool calls use the Foundry prompt agent `jarvis-pi`, while Voice connects directly to the GA Azure OpenAI Realtime deployment `gpt-realtime-2.1` (`OpenAI`, `2026-07-07`) via `JARVIS_VOICE_DEPLOYMENT_NAME` and streams shared 24 kHz PCM audio to the separate Microsoft `MAI-Transcribe-2-Streaming` (`Microsoft`, `2026-08-06`) transcription-only WebSocket via `JARVIS_VOICE_TRANSCRIPTION_MODEL` (never the isolated hosted `jarvis` agent, no dual ASR or fallback). Deploy runs `infra/main.bicep` before cutover, provisioning both deployments without deleting live resources and preserving any existing `JARVIS_VOICE_AGENT_NAME` and `JARVIS_VOICE_STARTUP_GREETING` Container App settings so an older image or rollback revision keeps working. Use the [ownership rules](architecture.md#foundry-agent-and-voice-deployment) and the [readback procedure](agent-context.md#verify-the-live-agents-read-only). A `jarvis-pi` version rollback is an owner operation: pin the known-good version, verify what is serving and preserve `KEEP THIS BLOCK`. Do not change Active concurrently with Deploy, delete the affected version or infer that existing sessions restarted. If the problem is code-owned, reconcile the source through a PR. To roll back backend Voice startup greeting, set `"backendStartupGreeting": false` in [voice-definition.json](../agents/pi/voice-definition.json) through a normal `main` PR so Deploy writes `JARVIS_VOICE_STARTUP_GREETING=false`.

## X reset alerts

Use an X developer app with [Filtered Stream access](https://docs.x.com/x-api/posts/filtered-stream/quickstart). For on-demand research the same app also needs recent-search access. Research reads use one page of up to ten posts and share the X balance with the stream. Monthly usage attributes first reads made by search to `research:recent`. Store its app-only bearer token as `x-tibo-stream-bearer-token` in the backend’s configured Key Vault. The backend reads the secret on connection and retries while it is missing. A replacement version takes effect on reconnect. Keep the backend awake for live coverage.

Dedicate the app’s stream rules to Jarvis. Edit handles, interests, delivery and pause state in **Proactive → People and topics on X**. The backend requests post fields plus `expansions=referenced_tweets.id` (for quoted post text on quote-posts) and reconciles its managed rules with those settings: one rule per saved person (their own posts and quotes, no reposts or replies) and word rules for topics without a handle. If diagnostics show `mixed_rules`, check for other rules on the developer app. X bills for [resources returned](https://docs.x.com/x-api/getting-started/pricing), including every post from a saved person that PI then leaves quiet, every expanded post in `includes.tweets` (quoted posts and replied-to parents) and any undelivered posts returned on a catch-up search page (`watch:quoted` in `dbo.x_watch_reads`). The estimate covers recorded reads at $0.005 each. The developer console provides the actual bill.

The owner setting `global.xDailyPostCap` (default 100 posts per UTC day, at most $0.50 a day or about $15.50 a month at the estimate; 0 to 1000) caps what the stream receives. It counts the unique post IDs read that UTC day, stream, gap catch-up, expanded quotes and search together. At the cap the stream disconnects, the X row and `proactive.tibo_stream` say `daily_cap_reached` / `daily_cap`, and it reconnects at the next UTC midnight. The cap has no iPhone control yet: ask Jarvis in Chat to change it (`update_settings`), or use `PATCH /proactive/settings` with `{ xDailyPostCap, expectedXDailyPostCap }`; a raised cap reconnects at once. `/proactive/status` shows `xDailyPosts`. A few posts already in flight when the cap is reached can still arrive and are billed. search_x is not stopped by the cap.

The X row under Proactive Sources reads the current stream state without making an X request. PI reads the stored `x` source status. Compare [stream events](reference/logs.md) by revision. The replacement polls every two seconds and repeats the handover request during its first minute. The holder closes and checkpoints on its next renewal or shutdown. The first rollout from a version without a lease waits for the shutdown checkpoint or expiry of a legacy heartbeat (150 seconds since its last write). A released worker stays available for rollback and no longer asks another holder to yield.

For a 429, check the endpoint, refusal and delay. Only an explicit `TooManyConnections` on the stream with no exhaustion signal takes the short backoff (5, 10, 20, 40 seconds then exponential up to 320 seconds, respecting Retry-After). Request limits and ambiguous refusals wait for the later of provider reset, Retry-After and local rate backoff. `retry_capped` reports a provider or stored deadline shortened to 15 minutes. A gap of at least 15 seconds starts one catch-up after indexing, bounded to 4 hours, 20 primary posts, 25 queries and the daily cap. `catchup_aborted` keeps the gap, including after exhausted post-storage retries. `catchup_failed` reports stale coverage. Check `catchup_truncated` and `catchup_cap` for incomplete coverage.

For `credits_required`, check the X developer app balance. For `access_denied`, check the token and stream entitlement. `received_reset` identifies a Tibo reset and `received_post` identifies another post queued for PI. Check the SQL receipt by post ID and match it to the PI event and decision. The retry queue holds metadata only. Other posts create an Inbox item only when PI delivers a finding. The selected notification option also creates a chat message and a notification outbox entry. Check APNs acceptance separately. Tibo reset alerts deliver immediately. Gaps longer than 4 hours or exceeding 20 missed posts can still leave older news unseen, and events already queued before a restart lose their in-memory post text after restart unless caught up on reconnect.

## Rotate credentials

- **GitHub App key:** Generate a replacement while the old key still works. Write the PEM to the `github-app-private-key` Key Vault secret from a protected temporary file, verify metadata and one authorised App-backed operation, then retire the old key and remove the temporary file. The key never goes to a sandbox.
- **GitHub webhook secret:** Write `github-app-webhook-secret` from a protected file, set the matching value in the GitHub App, and restart the backend to clear its cache. In Recent Deliveries, redeliver failures from the rotation window and verify their 2xx responses. Preserve the webhook URL and subscribed events.
- **Apple Maps key:** Create a replacement key with MapKit JS for the same Maps ID, write it to `apple-maps-private-key` and its ID to `apple-maps-key-id`, restart the backend revision, check one server route in Chat, then revoke the old key. See the [setup](../infra/README.md#apple-maps-server-setup).
- **Codex login:** Only re-seed when Settings reports **Action needed** and no Codex task or renewal is running. Use the Jarvis-only `CODEX_HOME`, not the operator's login. Write the resulting `auth.json` to `codex-login`, remove the temporary copy and let scheduled renewal verify health before starting another task.

For a Key Vault update, use the file form of `az keyvault secret set` with the configured vault and `--output none`. Never pass a raw value on the command line or print secret readback. [Infrastructure setup](../infra/README.md) owns configuration names.

## Recover a crashed task

Wait for **Needs attention** and inspect the Factory timeline and task branch. **Recover** starts a fresh session using the recorded branch, request and bounded history; uncommitted sandbox files are not restored. Verify actual branch and PR state before calling the work Done. Do not create a duplicate task or edit its SQL state directly.

## Use the sleep switch

Chat and Voice can read, sleep or wake the Jarvis backend with `backend_sleep`. Sleep sets the minimum to zero so idle replicas can scale down. Wake keeps one replica warm and can incur costs. Read the switch to verify the setting. Revision restart and rollback use the existing operator and release procedures.

Sleep is refused while tasks are Ready, Running or PauseRequested. Finish or cancel via the supported control. On wake, wait for backend and SQL readiness instead of repeating a write. Do not scale the backend directly while using the switch.

## Temporary SQL firewall access for an operator

Use Entra access through the authorised administrator group. If needed, add a temporary rule for only the operator's current public IP, then remove and verify removal. Do not broaden the Bicep-managed Azure services rule or add password auth.

## Restore the database to a temporary copy

Choose an available UTC point in the configured retention window. Use the [Azure SQL point-in-time restore procedure](https://learn.microsoft.com/en-us/azure/azure-sql/database/recovery-using-backups?view=azuresql) to restore to a new database, never over production. Verify the required schema and records with scoped access. Recover only the needed rows with an approved, reviewed script; clean up the copy and temporary access afterwards. Row-count agreement is not application recovery. Check retention and redundancy on the target before planning a regional recovery.
