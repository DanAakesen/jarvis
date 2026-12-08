# Jarvis architecture

System map from source. See the [plan](../PLAN.md) for release status and the [operator manual](agent-context.md) for commands.

## Stack overview

Image generation sends the prompt to the hosted Codex runner with a single-use artifact upload key. The runner signs in with the Jarvis ChatGPT subscription login. The configured Codex model handles the prompt and calls the native `image_gen.imagegen` tool of the Codex CLI pinned in [`runner/tools/package.json`](../runner/tools/package.json); the CLI chooses the rendering model, and the repository does not set it. The backend validates the uploaded artifact receipt before delivering it to Chat or the voice workspace.

| Component | Where it lives | Responsibility |
| --- | --- | --- |
| iPhone and Apple Watch | [apps/ios](../apps/ios), SwiftUI and `JarvisCore` | Chat, Voice, capture and push. iPhone and Watch dictation upload PCM to the backend for Azure Speech MAI-Transcribe-2.5 with automatic language identification. The Watch uses its scoped credential or the paired iPhone relay. Requests allow 30 s for upload and 20 s for transcription. |
| CarPlay | Native iPhone tabs and shared VoiceScreenModel | Uses the phone's authenticated data clients and Voice session. |
| Web | [apps/web](../apps/web), React, TypeScript, Vite | Browser UI, Entra sign-in, Chat and Voice. |
| Backend | [apps/backend](../apps/backend), Node 22, TypeScript, Fastify | Auth, Chat, `/voice`, tools and their receipts, PI gateway, scheduled jobs and push. Shared schemas and failure copy live in [packages/contracts](../packages/contracts). |
| Database | [Azure SQL schema and migrations](../db/README.md) | Chat history, owner settings, Personal Memory, Vault index, PI runs and situation, proactive queue, APNs registrations and delivery outboxes. After the one-time operational-document cutover, SQL owns Inbox and PI operational notes; the persisted cutover manifest records the imported Git blob identities. The backend runs forward migrations before listening; preserve existing checksums and matching down batches. |
| Vault and mirror | [Vault API](../apps/backend/src/vault), [mirror job](../apps/vault-mirror/README.md) | General Markdown notes and tasks remain in the GitHub vault. The mirror reconciles GitHub and Obsidian, with a Blob-backed base and a separate status record; the backend reads the status, not the mirror's working directory. The operator-only [SQL cutover](agent-context.md#operational-document-cutover) uses a read-only GitHub client and never writes to the Vault. |
| `jarvis-pi` | [agents/pi](../agents/pi), managed Copilot harness in Azure Foundry | Foreground reasoning and tool use; background wakes use the same agent in scratch conversations. |
| `jarvis-pi-live` | [Voice definition](../agents/pi/voice-definition.json), GPT-Live in Azure Foundry | Listens and speaks. It delegates tool work to its client, the backend Voice relay, which calls PI. The device does not run the tools. |
| Tool dispatcher | [PI MCP door](../apps/backend/src/pi/mcp.ts), [core routes](../apps/backend/src/core/index.ts) | Turn-scoped discovery and execution. GitHub (`gh_`) and Azure (`az_`) are backend bridges; the managed harness runs its own built-ins. |
| Decision | [Decision provider](../apps/backend/src/core/decision-provider.ts) | The backend's scoring service for reflex classification, browser steps, task recipes and PC actions. It sends the state and typed questions to the provider chosen in Settings and reads back answers. Jev is the default; the alternative is the Foundry deployment `decision-1` ([infra](../infra/README.md#decision-1-deployment)). A Decision call is not a PI turn. When the selected provider cannot produce a target, the caller acts as if no decision was made. |
| Proactive and push | [PI brain](../apps/backend/src/pi/brain), [scheduler](../apps/backend/src/proactive), [push](../apps/backend/src/push) | Ingest signals, wake PI, and durably send owner-visible outcomes via APNs. Not every event should wake the brain or send a push. |
| Software Factory | [Backend Factory](../apps/backend/src/factory), [runner](../runner), [PC bridge](../pc-bridge) | Durable coding work, GitHub status and worker events. PC actions run through the separately authenticated bridge, not in the Foundry session. |
| Service status | [Status reader](../apps/backend/src/system-status.ts) | Authenticated `GET /status` reruns the subsystem checks, bypasses cached provider results and returns `Cache-Control: no-store`. Overlapping reads share in-flight checks. SQL retains conclusive runtime or smoke results across replicas. Configuration failures, missing deployments and unreadable status history remain visible. Status reads retrieve that evidence without running a model or starting a runner. |

```mermaid
flowchart TB
    APP["iPhone · Watch · web"]
    CHAT["Chat route"]
    RELAY["Voice relay /voice"]
    LIVE["Foundry: jarvis-pi-live"]
    GW["PI gateway"]
    PI["Foundry: jarvis-pi and harness built-ins"]
    DOOR["/pi/mcp: find_tools + call_tool"]
    TOOLS["Jarvis tool dispatcher and bridges"]
    SQL[("Azure SQL")]
    VAULT[("GitHub vault")]
    MIRROR["Vault mirror job"]
    OBS[("Obsidian")]
    EXT["GitHub · Azure · other integrations"]
    PUSH["Reply worker and APNs"]
    LEG["Legend: box = component; cylinder = store; arrow = call or delivery"]
    APP -->|typed turn| CHAT --> GW
    APP <-->|audio and state| RELAY
    RELAY <-->|live session| LIVE
    RELAY -->|whole delegated turn| GW
    GW --> PI --> DOOR --> TOOLS
    CHAT --> SQL
    RELAY --> SQL
    TOOLS --> SQL
    TOOLS --> VAULT
    TOOLS --> EXT
    VAULT <--> MIRROR
    MIRROR <--> OBS
    SQL -->|outbox| PUSH --> APP
```

## The two Foundry agents

| Ownership | `jarvis-pi` | `jarvis-pi-live` |
| --- | --- | --- |
| Foundry owns after bootstrap | Live instruction text | Live instructions, output voice, greeting and `store` |
| The repository owns | `gpt-6.1-terra`, harness, tools, MCP connection and skills in [definition.json](../agents/pi/definition.json) | `gpt-live-1`, the `live` sub-protocol, client delegation and 24 kHz PCM contract |
| Deploy after bootstrap | Reads the serving version. For code-owned drift, carries forward its live instruction text, verifies the new version and pins it. No write when the code-owned definition matches. | Verifies the serving technical contract and model deployment; drift fails Deploy. Does not rewrite an existing voice agent. |

Chat and Voice use `manage_foundry_agent` to copy the serving definition when editing, and pin and read back a version when activating. If verification fails, PI reports the last known write and checks before retrying. Settings and deployment tools handle model roles and ARM deployments. PI deployment creation and deletion require owner confirmation. [Foundry agent API](https://learn.microsoft.com/en-us/rest/api/microsoft-foundry/aiproject)

Seed text applies only at creation. Preserve **KEEP THIS BLOCK** in the live main agent: it defines the turn-reference contract. Do not paste voice text into `jarvis-pi` or change Active during Deploy, which rechecks the serving version before writing and pinning.

Without a pin, the [provisioner](../.github/scripts/provision_pi_agent.py) reads the latest version.

<a name="voice"></a>

## Chat and Voice

- **Windows turn routing.** Bind Chat, steering and delegated Voice to the authenticated app and tab. A Voice grant goes on the first audio frame; PI gets a hint, not the grant. [Decision](#stack-overview) verifies the original tab, not the focused tab. See the [wire contract](ios/integration-contract.md#windows-turns-and-embedded-tabs).
- **One foreground PI conversation.** Chat and delegated Voice share `dbo.pi_conversation` and the gateway's FIFO claim, with a separate grant per turn. Waiting counts against the deadline (180 seconds by default; 90 for Voice). A Foundry 404 before any text can clear the provider binding for the next turn without replaying work or deleting Chat history. Wakes use separate conversations.
- **Chat.** Store the owner message, add [agent context](agent-context.md#agent-context) and stream text, tools and the terminal result. iPhone can follow an active turn or reconcile its committed reply without resending. App history, Foundry history and [logs](reference/logs.md) are separate.
- **Voice.** GPT-Live answers directly or delegates. After 1.5 seconds of quiet (at most 3 seconds), the audio-only relay stores the whole request and starts PI once, ignoring the delegation offset. It relays PI commentary. Near-silent PCM cannot start a response group or clear a pending lookup. New delegation, session end or timeout can stop PI; backchannels cannot. Chat history upserts delivered windows by ID without live actions.
- **CarPlay Voice.** The relay carries the call origin into each delegated turn. A CarPlay visual belongs to the shared phone transcript. Its save receipt confirms the attachment, and the owner can expand it from Chat.
- **Watch Voice.** The phone relays audio independently of captions and starts its peer timeout after opening the relay. Watch probes the link once per audio stall until an audio acknowledgement resets it. iPhone requests background time while Thinking or Speaking. Watch tries echo cancellation first, can retry unprocessed, requires fresh PCM after a route restart and reports playback completion. A stored turn does not prove playback.
- **Parity is a contract, not identical presentation.** The [replay tests](../apps/backend/src/voice/chat-voice-parity.test.ts) compare effects and failures through the routes, gateway and door with stubs. The [report helper](../apps/backend/src/voice/parity-report.testkit.ts) records presentation differences.

```mermaid
sequenceDiagram
    participant App as Voice client
    participant Live as GPT-Live
    participant Relay as Backend relay
    participant PI as PI gateway
    App->>Relay: Audio frames
    Relay->>Live: PCM audio
    Live-->>Relay: Transcript deltas and delegation
    Relay->>Relay: Finish transcript and store one owner message
    Relay->>PI: Run delegated turn in shared conversation
    PI-->>Relay: Commentary and reply
    Relay->>Live: Append commentary
    Live-->>Relay: Output audio
    Relay-->>App: Audio and labelled state
    Note over App,PI: Legend: solid = input or command<br/>dashed = event or result
```

## Tools, retries and failure copy

1. PI passes the **current** turn reference to `find_tools` and `call_tool`. Use an exact name returned by search; `otherMatches` are callable. Prefer aliases over new MCP entry points. GitHub and Azure bridges load on named searches with a bounded wait; the first search can ask PI to try again.
2. The door calls the normal `/tools/:name` route for Jarvis tools using the owner message bound to this turn. GitHub file reads carry the embedded source text and its resource URI. A download receipt alone points PI to `repo_read` for line ranges on the project's default branch. Read results above 24,000 serialized characters get a bounded preview, except `list_capabilities`; paging/status fields and receipts stay intact. Do not truncate action results.
3. **Replay ledger.** Within a live turn, a known local action with the same trusted `_meta` call ID, tool and arguments may reuse the earlier successful or uncertain result. This also covers a duplicate arriving while the first attempt runs. A different call ID is a separate request. Missing or reused-for-different-work IDs disable replay recognition; JSON-RPC IDs are not used. Reads, unclassified calls and remote bridge calls are not replay-suppressed here. `pi.mcp_tool` records the evidence; do not treat the in-memory ledger as durable exactly-once delivery.
4. **Unknown outcome is not failure to act.** If a write might already have run, say so (`outcomeUnknown`), preserve its receipts and verify before retry. A rejected or output-free rate-limited round can retry within its deadline. If a known response stream breaks, Foundry must report it cancelled with no output before the gateway replays it. A later failed round can still return recorded receipts.
5. **Plain copy.** [`failureCopy`](../packages/contracts) gives Chat and Voice the same failure meaning in writing and speech. Separate “nothing happened”, “might have happened”, and a confirmed tool outcome. A refused tool or a missing final answer is not evidence that prior work failed. See the [generated tool conformance table](tool-conformance.md).

Azure MCP 3.0.0 allows exact leaves for subscription and per-group resource inventory, Container Apps listing (no get/scale/revision), scoped storage/blob, Monitor metrics and health, and workbooks. It excludes raw KQL and web tests; use `read_backend_logs` for sanitized diagnostics. Separate Storage Queue tools use the backend identity: peek is non-consuming, receive temporarily hides messages, and deletion requires owner confirmation. The SDK does not retry send/receive.

```mermaid
flowchart TB
    STREAM["Foundry response stream"] --> ITEM{"Output item"}
    ITEM -->|message or known progress| SHOW["Emit text or evidence"]
    ITEM -->|unknown type| LOG["Log type and keep reading"]
    ITEM -->|function or approval request| END["Read to terminal event, then classify"]
    END --> NATIVE["Native: Foundry ran it; don't answer"]
    END --> CLIENT["Client-owned: settle once in a bounded follow-up"]
    END --> INCOMPLETE["Unknown: leave alone and log"]
    LEG["Legend: diamond = item type; arrows = gateway control flow"]
```

Foundry, not the backend, runs the harness's native shell and sub-agent work.

**Limits.** Foundry owns compaction and shares quota across rounds. A denial can precede the MCP door; compare `pi.stream_failed` and `pi.mcp_tool`. Live replay IDs are unverified.

`get_current_location` asks the foreground iPhone for a fresh fix and optional street address. `get_settings` (`location`) reads coarse location and permission, not the precise fix. iPhone samples on foreground entry and every five active minutes; writes are hourly at most unless permission changes.

MapKit runs on the signed-in iPhone using its precise fix or a supplied address. Nearest searches check 10 km, then 50 km, then wider if needed. PI gets a receipt, not the routes, resolved destinations or coordinates. The card and spoken estimate use the temporary result; history retains the request and handle for refresh. See the [workspace contract](ios/integration-contract.md#5-app-control-workspace-commands) and [Apple Maps terms, Attachment 6](https://developer.apple.com/support/terms/apple-developer-program-license-agreement/).

## Memory and Vault Knowledge

| Store or context | Rule |
| --- | --- |
| Session context | Recent conversation, turn receipts and situation. It helps with follow-ups; it is not a write to Memory or a Vault note. |
| Personal Memory | SQL through [`core/memory.ts`](../apps/backend/src/core/memory.ts) and its policy. Categories are bounded, nonblank free-form text selected by the model. Keys remain stable identity. Settings `/memory` returns Personal Memory, not notes. Automatic capture obeys the setting. An explicit owner request to remember can still save; acknowledge only after commit. Keep credentials out of model recall, embedding and storage. The shared PI gateway embeds a bounded query from the current message, recent Dan messages and About me, merges vector and full-text results with reciprocal rank fusion, and returns up to four source-linked matches. Lexical recall remains available if embeddings are unavailable. |
| Vault Knowledge | Markdown and tasks in the GitHub vault via Notes and `vault_*` tools. SQL keeps a rebuildable search/index projection, not a second note source of truth. Re-read the exact Vault revision before writes. |
| Vault mirror | Separate scheduled Container Apps job, with its own identity and base/status blobs. A successful job status is not proof a client has refreshed. Bicep defaults write-back to `dry-run`; do not infer the production setting from that default. |

### Vault note inventory and title repair

[`dbo.vault_notes`](../db/migrations/0103_vault_note_metadata.sql) indexes path, blob SHA, title and content-update time apart from search chunks, including title-only notes. Sync marks inventory ready before title backfill (up to 32 newest-first legacy reads, 20-second deadline). Repair updates only the matching SHA and leaves the content date. A write or Vault push during sync schedules a fresh-tree pass. A Git commit can succeed before its index update; sync repairs it.

Notes and Graph share titles. `/notes/summaries` checks up to 50 exact pin paths, outside page or graph limits. Missing or stale metadata uses a readable filename, not a scan or embedding lookup. iPhone can show an account-bound snapshot while revalidating newest-first pages without HTTP cache reuse.

An iPhone edit and folder move use the original blob SHA and one Vault commit. The filename stays the same; a stale source or occupied destination leaves the draft unsaved.

<a name="daily-integration-boundary"></a>

### Daily integration boundary

Health uses SQL `daily`. Foreground Chat, Voice and Health on iPhone sync permitted active energy. Nutrition uses one Copenhagen-day meal ledger and one eligible energy total, not both phone and exporter data. Clear-label logging uses an owner-message receipt; an estimate stays in SQL as a proposal until a later reply confirms the stored values. Training counts workout energy separately and retains coverage. Body All pages by metric and year. Home logs lifts to the Vault; Training edits SQL and Vault lifts, and `gym_lifts` reads both. See the [data model](reference/data-model.md).

The [owner Calendar API](ios/integration-contract.md#calendar) exposes Google recurring masters and exact occurrences, including provider versions and repeat metadata. iPhone Calendar reads the selected resource before editing or deleting and sends its ETag. Series edits target the master. The recurrence editor uses the provider time zone for weekday and end-date rules, with the selected display zone for ordinary date fields. On conflict, the user can load the latest event or rebase their draft. Optional edits leave guests intact. Confirmed edits refresh Home. The Home brief expands citations to their source references.

SQL owns [Notes preferences](ios/integration-contract.md#shared-notes-and-tasks-preferences) and [draft revisions](ios/integration-contract.md#shared-chat-draft). Notes clients replay ordered batches. The message transaction clears only the submitted draft revision.

The [owner Appearance profile](ios/integration-contract.md#shared-appearance-on-iphone-and-windows) uses conditional reads and per-field saves. iPhone seeds previously local choices only where missing, caches the finish in its App Group and sends it to Watch via application context.

`JarvisCore/Theme/JarvisThemeSpec.swift` defines the platform-independent iOS theme vocabulary, profile resolver and `JarvisSharedThemeProfile` App Group provider; `JarvisSwiftUITheme.swift` adapts its values to SwiftUI and exposes `EnvironmentValues.jarvisThemeProfile`/`jarvisTheme`. Shared page/card/control recipes and migrated screen spacing consume density, radius and motion. `JarvisIcon`, `JarvisMotion` and `.jarvisHaptics` centralize literal SF Symbols, optional animations and feedback. CI guards their entry points. The iPhone root injects the saved owner profile, and the shared registry supplies the editable Appearance fields and validates native edits once the profile is loaded. Home Screen widgets consume profile density in their outer inset and Notes/Factory list rows; their native widget shell radius and static charts stay system/fixed. Watch receives the serialized profile through the existing appearance application context. Cards and dashboard insets read the shared radius and density, controls use the shared touch target, and the orb respects zero motion. Native text and Factory widget status treatments use named roles. The Lock Screen Live Activity surface scales its content spacing and internal icon corner radius. U4's full legacy inventory/golden comparison and remaining per-screen migration are open.

## Proactive wake and Inbox review

People and topics on X share the global settings store with the iPhone and web editors. The foreground PI tool `proactive_x_watch` appends one specific interest at a time through the existing compare-and-write contract and deduplicates by handle and interest. Public handle discovery uses web research. One filtered X stream consumes the saved entries and applies their delivery choices. Direct Gmail, primary Calendar and Vault reads during a wake return per-record citations, including older records outside the recent situation sample. The live grant holds identities and verification times, without message or note bodies. The separate search_x tool uses the same server credential for one recent-search page of up to ten public posts on any topic. Identical normalized queries within a live PI turn reuse their in-flight or completed result. The backend keeps post text within the active lookup, accounts for unique daily post IDs, and makes verified links available to the wake. Background research respects the X source switch.

The owner's global X settings drive one direct Filtered Stream. Every person or topic has a relevance description. The backend reconciles provider rules and checks each candidate locally. Exact matches keep the established immediate watch delivery; provider-matched wording variants that pass explicit exclusions become normal budgeted PI events for a relevance decision against the current owner interest. PI receives the transient post text when available and must leave the candidate quiet when that context is missing; the backend also refuses a finding that cites a candidate whose text was unavailable to its review. This review does not issue another X read or store raw post text. A useful finding and source link go to the selected Inbox or Inbox plus phone notification destination. X post IDs deduplicate overlapping matches and replays. The existing Tibo reset subscription is the initial entry. The Proactive Sources row reads the connection state from the active stream worker. [Setup and diagnostics](runbook.md#x-reset-alerts)

The owner-only `GET /inbox/items` route reads the same Jarvis Inbox store used by PI and capture tools. It returns bounded summaries, supports explicit Work or Personal filtering, and omits scope for legacy notes whose scope is unknown. Internal scope metadata is removed from visible note content and excerpts. iPhone, Windows desktop and web show this list in a separate Inbox section inside their existing Proactive area; Findings remain a distinct list. In Chat and Voice, an actionable owner intention is routed to the ordinary Vault Tasks contract even when it has no due date. Casual remarks do not create tasks; Jarvis Inbox capture remains available for an explicit request to save an idea there.

On an event or scheduled review, PI first assembles available context from owner settings, the synced Vault index, related memories, Inbox references and prior feedback according to enabled sources. These reads use no model tokens or new X reads. A budget or spacing hold leaves events pending. At the next eligible review the runner reads context again, groups pending changes and asks PI for a fresh judgment. A hold consumes no event retry attempt. A later source revision can supersede an earlier one.

After admission, enabled providers can supply current facts and the current Vault `p0.md`. PI checks what still holds before contacting the owner. Its editable Proactive routine governs whether further research or outreach is useful. Ordinary X matches carry source links and watch delivery choices. The incoming post body is available briefly in process memory. After expiry or restart PI must verify a finding before sending it.

Calendar tools are available to an admitted wake when the Calendar source is enabled. A correction to an existing event reads that exact event immediately before the conditional ETag write; omitted fields, including guests, remain unchanged, and wake updates suppress guest notifications. `calendar_add_travel_buffer` mechanically applies PI's selected time and details. It accepts actual source-event IDs or a stable leg key, checks the complete requested time window for overlap, writes without guests, and verifies by reading the provider event back. Its provider ID remains stable across wakes and restarts, so a retry updates or returns the same calendar event. PI chooses whether a travel block is useful, its exact time and wording, and whether adjacent events form one transfer. The editable Proactive routine supplies the 30-minute estimate when an endpoint is unknown; routing evidence is used only when available.

Weather cannot wake PI. With Calendar and Weather on, the calendar poll picks the earliest qualifying trip within 24 hours with a destination: a drive of at least an hour, an explicitly long drive or a recognised outdoor activity. SQL reserves once per Copenhagen day, even on failure. Reuse requires the same event, start and destination that day. Outreach requires calendar and adverse-weather evidence for that trip. Manual requests use the normal tool.

```mermaid
flowchart LR
    EVENTS["Changes from enabled sources"]
    QUEUE[("Deduplicated event queue and future follow-ups")]
    SCHED["Scheduler: tick, slots and Check now"]
    CONTEXT["Read current settings, priorities and available records"]
    BRAIN{"Budget, spacing and turns allow a review?"}
    WAKE["PI verifies evidence and evaluates it afresh"]
    INBOX["Inbox review and eligible follow-up"]
    DELIVERY["message_dan: evidence, stored Chat reply and push"]
    EVENTS --> QUEUE --> CONTEXT --> BRAIN
    SCHED --> CONTEXT
    BRAIN -->|held until next eligible review| QUEUE
    BRAIN -->|eligible scheduled slot| INBOX
    BRAIN -->|due and permitted background wake| WAKE
    WAKE -->|if PI chooses to reach out| DELIVERY
    WAKE -->|Inbox-only X finding| INBOX
    WAKE -->|nothing useful| QUIET["Record the outcome"]
```

- The PI event queue records source identities and revisions. External Vault edits enter the next eligible review. GitHub webhook events (pushes, workflow runs, deployment statuses and the rest, source `github`) do not: the queue's entrance drops them unless `repositoryEvents` is on in the Proactive settings (off by default, [#2238](https://github.com/DanAakesen/jarvis/issues/2238)). It is a boolean beside the source switches, not one of the source ids, because the iPhone app decodes that list into a closed enum and the source tables constrain their ids; it persists under `github` in `proactive_settings.sources_json`, so it needs no migration, and `PATCH /proactive/settings` accepts `{repositoryEvents}`. On start-up, and again on the next tick after the Proactive preferences change, the event path closes every unprocessed `github` event with the outcome `rule: repository_events_off` while the switch is off (`closePending`, safe to repeat; a closed event is not reopened). Everything else that reads the webhooks is untouched, because the gate sits only at the queue entrance: Factory issue-label task starts and delivery reconciliation, the checks loop and project policy, the Vault push sync and reminder planning, task status receipts and the Now feed alerts. Initial imports and Jarvis-authored Vault updates are excluded from outreach. Task, workout and meal digests retain the Copenhagen review windows at 10:00, 14:00 and 20:00. An admitted 07:00 or 18:00 review can fold in pending digest changes.
- Every 15 minutes Gmail history and Google Calendar increments resume from durable, account-bound checkpoints. Gmail follows inbox membership across categories and read states. Calendar tracks the primary calendar and its recurring series, moves and cancellations with one sync token. Initial synchronization establishes a silent baseline. Changes carry the IDs for a targeted thread or event read. Reading, unreading, archiving or deleting a message, and a Calendar update that leaves the title, time, location, description, meeting link and the other attendees' responses unchanged (a fingerprint of those fields is kept with the snapshot; the owner's own RSVP is not part of it), are stored as evidence and never wake PI; a new message, a created, moved or cancelled event, a title change and a change in any of those fields do. A snapshot stored before the fingerprint existed counts as unchanged once. An expired provider cursor requires a new baseline and leaves a diagnostic.
- Situational state is an 8 KiB, 48-reference working context. Source authority receipts and proactive digest events persist separately. A refresh keeps references needed by existing facts, follow-ups and summaries, then includes newly observed references while they fit; overflow does not discard source receipts or digest changes. Whether a source has been observed before (first observation is a baseline, never an event) comes from those receipts and the source's last successful status, not from what fitted into the compact context. Source freshness metadata is mirrored into the compact context only while it fits the cap; the durable source status keeps it otherwise, so a full context no longer makes a commit fail on size. A schema or credential-marker failure still throws at the final parse.
- X uses the direct filtered stream. Provider-matched candidates queue metadata and never create bookmarks. Exact local matches retain their current watch delivery; wording variants outside an explicit exclusion go through the ordinary PI review budget. Candidate notices use the existing durable retry worker until their metadata event is accepted. Post text is available for one review in process memory for up to 15 minutes. A restart, expiry or eviction leaves a reference only; PI does not fetch the candidate again and leaves it quiet without its text, and the backend refuses a finding for it. PI receives the same current priorities and owner routine as other sources, and selects whether to deliver a finding. The backend attaches the source link and enforces the current watch destination. Tibo reset alerts deliver the derived Copenhagen time immediately, including during quiet hours. SQL retains IDs for accounting, deduplication and pending candidate delivery. No post text is written to the delivery queue or archived in the Vault.
- On an admitted wake PI receives the change details and related context. It can read original records, check other enabled sources, research public facts and keep a standing watch. Owner commitments are checked against Vault Tasks, and PI points to a matching task when one exists; Inbox follow-up tools apply only to returned Inbox items. A due watch carries a reference to the private note documenting the interest. For delivery PI cites the event IDs and any additional verified situation evidence. The server verifies the references, commits the chat message and queues its push. The private daily note in `PI/Log` records the events, checked tools, actual outreach and PI's explanation of what warranted action or silence.
- A refused `message_dan` call returns the reason and what to change, and the same wake can retry. Each refusal carries one fixed code from `outreachRefusalCodes` in [event-queue.ts](../apps/backend/src/proactive/events/event-queue.ts) (at most 19 characters, no text, no personal data) that maps to a hold reason (`missing_evidence`, `source_policy`, `repeat`, `message_limit`, `invalid_message` or `delivery_error`). Every call first clears the hold, so the wake counts as held only when its last `message_dan` call was refused. A held wake stores `background_outreach:held:<reason>:<code>` as the event outcome and the run reason (`digest outreach held:<reason>:<code>` for a digest). Both fit the existing column sizes, so there is no migration. Readers that predate the code get the reason alone: `backgroundOutreachDecision` and `digestDecision` accept an optional known code, and `/proactive/status` and `/proactive/runs` drop it. The code is also in the `pi.brain` and `pi.brain_run` logs as `holdCode`, with every refusal of the wake in order as `refusalCodes`, and in the decision log. A cited record matches by its event reference or identity, or by the natural reference the wake prints (for example the Gmail message reference) when the instants also match exactly; a record read twice stays citable by either read. Invented references and instants are still refused.
- Before a wake is admitted, the [priority screen](../apps/backend/src/proactive/events/priority/service.ts) scores every waiting event against the owner's editable priorities policy. The scorer gets metadata only (an opaque `source:kind` class, minutes until the subject happens, whether it concerns the owner directly, the source's importance marker and how earlier events of that class ended), never event content or the event's age, and nothing in the scoring path names a source, sender or repository. The policy is plain text with 16 numbers in append-only `dbo.proactive_priority_policies`: half-life, floor, target, burst size and ceiling, how soon counts as soon, how long a subject may be past before the floor closes the event, the history window, and the weights of the deterministic fallback. `GET` and `PATCH /proactive/settings` and the `proactive_preferences` tool read and edit it as `eventPriority`; a change is a new version and applies from the next screening with no deploy. `gpt-6-luna` (the cheapest chat model in the price table) scores each event once, when it is first seen, in batches of up to 40, at most 160 per screening and 45 seconds of scorer time per screening (a call gets the smaller of 30 seconds and what is left); unreached events are not claimed until a later screening scores them. Each event stores its score, up to three reason codes, the scoring policy version and whether a model or the deterministic fallback scored it. The stored score never changes; the claim applies decay: the score halves per half-life once the event has waited past the target, counted from the later of its arrival and the moment its subject passed. The claim query computes that decayed score in SQL (`proactive-event-store.ts` `peekWindow`, capped at 64 half-lives) so the claim order is the effective order; the filtered index `IX_proactive_events_pending_rank` only narrows the scan to unprocessed rows, the sort key is computed per row. An event closes without a turn (`below priority floor`) only when all of these hold: its decayed score is below the floor, a model scored it and the score and policy version were saved, its subject has not passed less than `pastCloseMinutes` ago (a recently passed subject is ranked low, not closed), it is not a row that was already waiting when migration 0131 ran, a turn is available (daily allowance left, money left within the monthly cap) and the policy was readable. An event that concerns the owner directly or carries a critical or high importance marker is never closed by waiting alone; it stays pending and `explain` says why. A fallback score only orders events and never closes or folds them. Five or more similar events scored by the model under the burst ceiling collapse into one summary item: similar means same class and the same neutral `group` key the producer set (a hash of the repository, mail thread or recurring series), so ungrouped events never fold. Each folded event closes as `collapsed into <id>` and stores the summary in `collapsed_into`; the summary is exempt from the floor until a wake has claimed it once, and the wake shows the number folded in. The wake claims events in decayed-score order with `claimIds`, and the daily turn setting, monthly cap and check-in reservation apply as before. Score is the primary order; the owner-class-first, arrival order of the paragraph below is the tie-break between equal scores and the order of events that have no score yet, in the SQL and in-memory queue alike. The owner-class table and the background pacing are not part of scoring: the scorer never reads them, and the pacing check runs on the screened batch, so a background-only batch is still paced after its closes, folds and scores are stored. Scheduled runs claim with the plain owner-first order. Scoring spend goes to `dbo.proactive_spend` with `kind = 'scoring'`, so it counts against the monthly cap and `budget.scoringSpendDkk` reports it separately. A scorer failure, a timeout, a failed score or spend write, or a monthly cap that cannot cover the worst case of a batch falls back to a deterministic order (owner-direct and time-critical first, weights from the policy), never closes anything, never blocks the queue, and is logged as `pi.priority` with counts and codes only. Spend rows are kept in memory and written idempotently by run id; a failed write falls the batch back and retries at the next screening, and a restart can lose at most the one unwritten batch (under 0.02 DKK). `GET /proactive/events/explain` reads the stored score, reasons, scoring policy version, outcome, lateness against the current target and, for a waiting event, why it is still waiting. Outcomes from earlier events of the same class over the history window (14 days by default) and the owner's thumbs feed the next score as counts and add at most the fallback history weight to the fallback score. The window is the only guard against a self-reinforcing record: a class that is always closed never earns a sent outcome and ages out of the window instead of staying low forever; no share of closed classes is let through, because sampling low-value events would spend turns on them.
- On an enabled event or scheduled review, read the pending event metadata without leasing it and assemble owner context, indexed priorities and applicable SQL recall before checking paid-turn admission. Preparation uses existing data and lexical recall. Provider refresh and model work follow admission. A new review reads current context again.
- The brain combines events, watches and sweeps with source switches, dedupe, spacing, quiet hours and its own allowance. The model chooses what matters; durable evidence prevents duplicate follow-ups and stale or disabled sources. Exact reminders have a separate delivery path regardless of the brain switch.
- Durable owner changes made by a background wake create per-action SQL receipts at the tool dispatcher. **Each tool declares its own receipt** next to its definition (`receipt: { intent, changed }`, [`tool-receipt.ts`](../apps/backend/src/core/tool-receipt.ts)); there is no central list of tools, and a tool without a declaration never produces an "I did X" claim. [`action-outcome.ts`](../apps/backend/src/pi/action-outcome.ts) turns a returned result into `changed` only when the declaration finds a positive signal. A conflict, a pending approval, a replay, `alreadyPosted`, `alreadyAdded`, `created: false`, `needsDetails`, an idempotent no-op, an already archived mail or a vault write without a commit is `unchanged`. `partial`, `unverified`, `unknown`, a mixed batch (which names only the completed items) or a result the declaration cannot read is `unconfirmed`. The text says in plain language what was done and to what, never shows a tool name, and is cut between grapheme clusters. The dispatcher writes the receipt **ahead of the external write** as an `unconfirmed` row and then settles it (`confirmed`) or discards it (a refusal, an error or `unchanged`). A crash or an unknown outcome keeps the row, and the owner is told that the action may have happened and should be checked, never "done". Remote GitHub and Azure tools get no write-ahead and only a `reported` receipt after success. After the run, uncovered receipts are grouped into bounded Chat messages, as many as the confirmations need and never an "and N more". The existing brain ticker recovers finished or six-minute inactive receipts after a restart, using a lease and without another model turn or a repeat of the external action. A delivery that keeps failing does not block later runs: it is retried with backoff (1, 5 and 15 minutes) up to four attempts, then marked `abandoned_at` and logged once as `action_receipt_abandoned`. **Delivery policy:** the Chat message is always stored. The push is sent at once at any hour and does not wait for quiet hours; it follows only whether notifications are switched on at all. With the brain switched off or paused the message is still stored and no push is sent. The push title is generic ("Jarvis made a change", "Check a Jarvis action") and its body is "Open Chat for details."; detail stays in Chat. Receipt messages do not count toward the daily proactive message limit (`pi_message.action_receipt`). A `message_dan` message covers receipts by action ID: the server appends the confirmations of all pending actions after the category and policy checks, sends them as their own message when they do not fit, and passes only the base text on to an X-watch Inbox finding. The chat message, its outbox row and the coverage commit in one SQL transaction in `addProactiveMessage`. The in-memory and SQL receipt stores run the same [contract tests](../apps/backend/src/database/pi-action-receipt-contract.testkit.ts). `queued` records outbox persistence, while provider acceptance remains in the normal delivery receipt.
- Missing switch state means **Off**. iPhone Settings and Proactive share enablement. `PATCH /proactive/settings` checks the revision for background procedure edits and stores the override in [SQL](../db/migrations/0105_proactive_brain_instructions.sql). The [wake formatter](../apps/backend/src/pi/brain/wake.ts) injects the saved procedure or bundled default before event evidence, separately from delivery policy. `/pi/brain`, `/pi/status` and `/proactive/status` read state without starting a model.
- PI owns the 07:00 and 18:00 Copenhagen slots and Check now. The 07:00 wake receives appointment start and end times and does relevant read-only preparation before reporting what it found. At the daily turn cap, pending events wait until Copenhagen midnight. An event-covered slot can run its Inbox review once even at the cap, without a second PI wake. No brain configured means no slots claimed.
- **Event priority.** One rule table, `OWNER_EVENT_RULES` in the [event types](../apps/backend/src/proactive/events/types.ts), splits events into owner class and background class for the in-memory and SQL queues alike. Owner class: a new mail message, a created, moved, cancelled or retitled Calendar event, an owner Vault edit (including a priority change), follow-ups, reminders, alerts, a failed Deploy workflow run and a failed check run on the default branch (both GitHub rules apply only while `repositoryEvents` is on; otherwise those events never reach the queue). Everything else, including other GitHub activity, observations, worker and cost events and timer reviews, is background. A claim and a peek order by class (owner first) and then by arrival, so a fresh owner event is in the next wake even behind a backlog; background events ride along in the same wake up to the 30-event limit and are otherwise drained in arrival order. They do not expire while they wait: the 24-hour stale rule compares an event's received and occurred times, not its time in the queue, so an unprocessed background event stays until a wake takes it. A GitHub `workflow_run` carries no default-branch or CI marker today, so a failed CI workflow run is background; its failed `check_run` on the default branch is the owner-class CI signal.
- **Background wakes and the daily turns.** A wake whose due events are all background class is paced through the owner's Copenhagen day and does not read the quiet-hours setting. With `budget = allowed − scheduled runs still ahead today (07:00, 18:00 and 21:00) − owner reserve` (the reserve is a sixth of the daily turn setting, at least 1, so 2 of 12; `ownerTurnReserve`) it runs only while `turns used today < floor(budget × share of the day elapsed)`, using the same day boundary as the daily cap. So none is available right after the reset, they open evenly through the day, and a background wake can never take the allowance below the scheduled runs ahead plus the owner reserve. The check runs before the claim: when it fails the tick returns `paced`, claims nothing and reserves no turn. It then wakes at the earliest of the next paced turn, a due watch and the next owner-class event or event due later (a retry, a held digest change), because a refused tick does not read the queue again and would otherwise drop those deadlines (`nextDueAt('owner')` and `nextDueAt(undefined, now)`; events already due are the ones being paced and are left out, so it cannot spin); the background events stay waiting and ride in the next owner-class or scheduled wake. A batch that holds a due timer review is not background-only, so the review is never paced or deferred because repository events arrived beside it. The SQL claim runs in a transaction behind a per-owner application lock, because the computed owner-first order cannot use an index and a locking scan would otherwise make a concurrent claimer skip every row. The reservation applies the same rule (`reserveBatch`, in-memory and SQL), refusing with `daily_cap` while `used < allowed`, so a race with another reservation cannot overspend. Owner-class events, scheduled runs, digest windows, reflection and continuations use the full allowance. A background-only wake does not satisfy the next scheduled slot, while an owner-class wake still does. A scheduled run folds in ordinary due events up to 30, owner class first, along with any digest changes. The count of turns used includes owner and scheduled turns. The daily turn setting, the 10-minute gap and the monthly cap are unchanged. The old one-shot pipeline (`JARVIS_PROACTIVE_EVENTS_ENABLED`, never together with the brain) counts its own model batches and never reserves through the shared slot service, so it cannot receive `paced` and its blocked-outcome list does not need it.
- Each background wake reserves its first known-cost allowance in the SQL batch. Before a follow-up Responses request, PI adds the completed rounds' estimated cost and one more request allowance to that same batch under the owner lock; continuation does not consume another daily turn. A continuation that cannot fit the remaining monthly budget, or reaches a new Copenhagen month, stops before the next request. The monthly cap applies to Jarvis's estimated-cost ledger; provider billing can still differ from the request allowance.
- The upcoming Calendar context sample covers the next 48 hours; Travel queries its own days 3–7 window. Continuations keep the original Google query. Each background window reads at most two pages and 50 returned events.

The [daily Azure cost report](../infra/README.md#daily-azure-cost-report) queries posted actual charges from the first UTC billing day of the current month through report time and uses the reply outbox, not a PI wake. The push contains only the subscription summary; Chat has the full breakdown. Chat delivery deduplicates by Copenhagen report day; group costs are included in subscription costs, not added to them.

The six-hour spike review compares ledger totals for today and the previous seven complete Copenhagen days. It can queue one cost alert per local day when both thresholds are met.

## Reply push and reminders

The delivery ticker saves each due task reminder and its everyday Chat message in one SQL transaction. The finding ID identifies the occurrence across retries and links the message to its task details. A committed message wakes connected chat clients. APNs and web push retain their existing delivery receipts.

Successful task writes and external vault pushes both wake the same reminder planner. It reads eligible task files, coalesces changes, and deduplicates schedules in SQL. At delivery the ticker re-reads the task and includes its exact reference when the match is unique.

```mermaid
sequenceDiagram
    participant Chat as Chat and proactive comms
    participant SQL as Conversation store and outbox
    participant Worker as Reply notification worker
    participant Apple as APNs
    participant Phone as iPhone or Watch
    Chat->>SQL: Commit reply and outbox rows together
    Worker->>SQL: Lease pending row
    Worker->>Apple: Send the stored preview and exact target
    Apple-->>Worker: Provider result
    Worker->>SQL: Store result for this registration
    Apple-->>Phone: Deliver notification
    Phone->>Chat: Tap opens exact session and message
    Note over Chat,Phone: Legend: solid = request<br/>dashed = provider result or delivery
```

The normal reply sender is [`reply-notifications.ts`](../apps/backend/src/push/reply-notifications.ts), not an inline callback. Ordinary Chat replies use the stored 160-character preview; proactive replies use the full persisted message as the APNs body and a short title from the same PI turn, the deterministic producer, or a run/evidence fallback. Message text is written as Markdown for Chat, so every title, preview and body first goes through the shared [`markdownToPlainText`](../apps/backend/src/push/notification-text.ts): a link keeps only its label, and emphasis, code marks, headings, quotes and list markers reduce to their text, while text that only looks like Markdown stays as written. The stored Chat message is unchanged. The title is persisted in the existing delivery envelope; the worker reloads the full body from the matching PI message receipt, so retries preserve the same title and payload. The preview (160 characters) and the body (only when the serialized payload reaches APNs's 4,096-byte limit) are shortened by `shortenAtWord`: grapheme-safe, at a word boundary, ending with `…`. A tap is a `jarvis.reply` target, not an approval or a `jarvis.proactive` item. Watch may defer the tap while busy and retains the exact target across refresh. Automatic task reminders record native acceptance per planned occurrence and registration. Retries track each task separately. A fresh occurrence can use Web Push or a replacement phone while another is awaiting a delivery result. Each retried APNs payload keeps its collapse identity unless a definitively rejected batch splits into different payloads. A retired device can be replaced after a definite provider rejection. An ambiguous provider response retains its receipt to prevent cross-device or Web Push replays. Explicit reminders use their own occurrence outbox and terminal evidence; see [migration 0102](../db/migrations/0102_owner_reminder_delivery_outbox.sql).

## Deployment and qualification

```mermaid
flowchart LR
    PR["Ready PR on current main"] --> CI["Exact-head CI and independent review"]
    CI --> RECEIPT[("Qualification receipt: head, tree, checks")]
    CI --> MERGE["Integration merges tested tree"]
    RECEIPT --> DEPLOY["Deploy verifies tree before Azure access"]
    MERGE --> DEPLOY
    DEPLOY --> READY["Bicep, components, PI readiness and release evidence"]
    READY --> TF["Separate signed TestFlight build from main"]
    LEG["Legend: cylinder = immutable artifact; arrows = build order or input"]
```

- [Bicep](../infra/README.md) owns Azure resources. The backend uses managed identity and clients use Entra; credentials stay server-side.
- [CI](../.github/workflows/ci.yml) qualifies the exact PR head. [Deploy](../.github/workflows/deploy.yml) verifies the merged tree, reuses compatible inputs and records [release evidence](../.github/scripts/release_state.py).
- Readiness verifies provisioning and the applied revision, not live conversations. [TestFlight](agent-context.md#testflight-build) separates signing and Apple availability from device acceptance.

<a name="sandbox-credentials"></a>

### Coding sandbox

Factory runtime sandboxes are not this repository's development environment. Credentials belong to the runner, its managed identity and protected secret storage. See the [runner](../runner/README.md) and [infra map](../infra/README.md) for those boundaries.

Factory delivery uses one owner-scoped snapshot of the worker, linked pull request, current commit checks and target-branch requirements. iPhone, Windows and ActivityKit consume the same ordered stage evidence. Jarvis Work Status uses that evidence in Chat and Voice. Signed GitHub events advance receipts for the original conversation and feed the standard reply push outbox without a new model turn. Merge and rerun validate the current PR head at execution time.

### Cost

Foreground PI tracks input, cached input and output separately; background reserves and reconciles its own allowance. See [cost and safety](agent-context.md#cost-and-safety) for approval rules.

## Invariants to keep

- **P0: same tools in Chat and Voice.** One foreground PI conversation and dispatcher; do not add a second provider or path to mask failure.
- **Model decides; code proves facts.** No new approval or confirmation gates for PI except delete and the approvals Dan keeps: calendar changes, Windows PC control, Foundry model deployment changes, and saving a nutrition estimate, which stays a proposal until he confirms it ([decisions](decisions.md#2026-12-07--local-development-workers-orchestrator-merge-and-approvals-that-stay)). That product rule does not remove sign-in, owner identity, data provenance or safe delivery checks. An accepted request or APNs send is not proof of the final outcome.
- **Unknown outcomes stay unknown.** Use actual receipts and require a readback before recommending a retry of a potentially committed action.
- **Qualify the exact tree.** Merge through a PR with independent review and green checks for its current head on current `main`; the PR author may merge after those checks. See [merge and release](agent-context.md#merge-and-release).

## Windows app

Electron main owns the encrypted Windows session, API transport, streaming, media permissions and isolated browser views. A sandboxed preload exposes domain operations. Windows shares the web/iOS Microsoft registration with a distinct localhost path `/jarvis-windows`. The owner API stores shared Appearance, preferences and draft revisions. Workspace registration binds each Chat or Voice turn to its Windows client and originating tab. Desktop placement remains local.

On Windows, Chat tabs render in an Electron view within the right pane. The pane reads bookmarks from the local Chrome profile named Dan when the tab view opens and when Jarvis regains focus. Website sign-ins are established inside Jarvis. The signed-in Jarvis account uses a persistent browser partition that survives app restarts.

## Shared profile context

Background PI and the one-shot event consumer read About me from global Settings. The one-shot consumer loads the profile after a queue claim survives filtering and includes it when detecting a change since the preceding timer review. Proactive settings revisions track the review routine and delivery policy.

Global Settings stores Jarvis's Soul in `identity.description` and Dan's curated About me text in `profile.about_me`. `buildPiOwnerContext` supplies both, response length and mode preferences to the shared PI owner context for Chat, Voice through PI and wakes. Soul is the single character field; response length and mode instructions remain separate. Migration 0128 folds explicitly saved legacy tone/style values into Soul and removes those fields after the updated clients are available. The foreground authority line precedes the Soul. Profile text inside the Soul escapes markup characters so the app owns the block delimiters. Home briefs receive the same profile as guidance and owner-provided facts. Profile edits append revision snapshots to `dbo.profile_history` in the same SQL transaction as the settings write. The owner-only `/settings/profile-history` endpoint returns the revision list for clients to display and restore through the normal settings update. The separate GPT-Live voice front end still uses Foundry-owned text. Released Voice 17 (`jarvis-pi-live` version 17) received the corresponding instruction update.

Daily profile reflection uses the existing background ticker in the 21:00 Copenhagen window. The job reads a bounded batch of up to 20 owner messages. With no cursor it starts from the most recent batch, then processes messages after that cursor in chronological order. Credential-shaped messages are excluded. The job reserves one SQL-backed background turn just before its tool-free model call, subject to the same spacing, daily allowance and monthly cap as PI. Profile revisions retain all cited message IDs, and Personal Memory entries keep their exact source message. The runtime setting `memory.captureHealthAndFinance` defaults to false. With automatic capture enabled, an owner can opt into remembering their own stated health and financial facts in Azure SQL. Reflection rechecks the settings before saving a proposal. Foundry returns a structured proposal. If reflection fails, its log records a bounded failure stage or validation reason. The cursor advances after writes complete. Proactive status reads the latest completed review from SQL.

PI supplies Chat and Voice with the fixed private `PI/Notes/Vault map.md` first, then bounded `p0.md` excerpts and the rolling path/title index from the SQL Vault index. The map remains an owner Vault note; PI reads and updates its managed section through a restricted exact-path capability using only bounded path/title metadata and the already-budgeted daily reflection completion. It adds no model or embedding call. Reflection preserves unmarked owner prose and checks the source inventory hash before updating. The map's exact-path SQL chunks are lexical-only; it is skipped by vector embedding and does not enqueue a digest event. A one-second independent context lookup lets Chat/Voice continue with p0 and the existing index if the map is unavailable. Reflection refresh is optional when the Notes source is off or Vault/index access fails.

After the operational-document cutover, PI decision records, working notes, watches and Inbox items use SQL as the sole authoritative store, keyed by their legacy logical paths. PI exposes paged `pi_notes_list` and `pi_note_read` tools to interactive turns and wakes; watch and Inbox actions keep their dedicated tools. Generic Vault search, read and write exclude paths classified as Jarvis operational records, plus the managed map, while unrelated owner-authored Vault notes remain available. Automatic private notes stay in Jarvis storage. Before a generic Git-backed note or freeform task write, the server verifies the exact stored owner message against the destination path and full proposed additions (or the server-derived note diff); oversized proposals fail without truncation. PI-supplied reasons are excluded from Git commit metadata. Structured task status and schedule operations keep their existing behavior.
