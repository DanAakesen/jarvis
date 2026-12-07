# Jarvis hosted agent

The Foundry hosted agent `jarvis` answers isolated chat runtime tests. A chat
session created with `POST /conversation/sessions` and `runtimeTest` set to
`current` or `copilot` is answered by this image. Every other chat turn goes to
`jarvis-pi`, and voice runs on `jarvis-pi-live` (see
[The two Foundry agents](../../docs/architecture.md#the-two-foundry-agents)).
Deploy builds the image and publishes it on the `invocations` protocol only, so it
advertises no WebSocket voice protocol. The host still serves the retained voice
bridge, which CI smoke-tests over a local WebSocket.

| File | Role |
| --- | --- |
| `main.py` | Entry point: builds the Responses model client and the lazy managed `copilot` runtime, then runs the host |
| `voice_runtime.py` | `create_app` builds the `VoiceAgentServerHost`, registers the chat handler and binds the retained voice bridge's session callbacks |
| `chat_runtime.py` | The chat handler on the `invocations` protocol: verified history, incremental SSE, the `current`/`copilot` runtime choice and three fixed administrative operations for the managed runtime |
| `chat_telemetry.py` | Content-free chat stage timings (tracer `VoiceHostedAgent.Chat`) |
| `conversation_memory.py` | Rolling summary of older chat messages: fetch, prompt text, background refresh and failure fallback |
| `model_client.py` | Foundry model adapter and tool loop with the per-session model and reasoning effort: the Responses API, or Anthropic Messages for Claude models on chat and smoke turns and on turns with images |
| `model_contract.py` | Types the model clients share: `StreamingModelClient`, `ConversationSummarizer`, `AcknowledgmentBoundary` and `ToolLoopStalled` |
| `state.py` | `ModelMessage`, `ModelImage` and the `ModelSettings` snapshot that chat, the model client and the tool client share, plus the retained voice bridge's session state |
| `jarvis_tools.py` | `BackendToolClient` for the backend tool registry, the per-turn request context and the loaders for the three JSON contracts below |
| `tool_lookup.py` | `find_tools` and `call_tool` meta tools on the Responses path; the backend ranks voice tools the same way in `apps/backend/src/voice/voice-tools.ts` |
| `calendar_flow.py` | Calendar replies use backend evidence, never conversational staging claims |
| `visual_context.py` | Bounded provenance for user-requested visual observations |
| `stream_keepalive.py` | Keeps a streamed turn connected without a time limit on its work |
| `managed_runtime_factory.py`, `managed_copilot.py`, `managed_policy_client.py`, `managed_bindings.py` | The lazy managed `copilot` runtime: an HTTP Responses bridge to an explicitly configured managed Copilot prompt agent that keeps Jarvis's application policy, with agent-authenticated durable native bindings |
| `managed_copilot_definition.py`, `managed_definition_fingerprint.py`, `managed_policy_compatibility.py`, `managed_policy_template.py`, `managed_provider_cause.py` | Pure helpers for that runtime: definition construction and readback checks, canonical fingerprints, activation evidence for an exact target, the single `{{jarvis_policy}}` instruction value and content-free provider diagnostics. They never provision an agent or grant access |
| `response_coordinator.py`, `response_telemetry.py` | The retained voice bridge: response sequencing and response telemetry (tracer `VoiceHostedAgent.Response`); not a normal voice route |
| `identity-contract.json`, `presence-instructions.json`, `limits.json` | Contracts that `jarvis_tools.py` reads at start-up and the image copies |
| `scripts/smoke_test.py`, `tests/` | The model-free `/help` smoke turn over the WebSocket, and unit tests for tool lookup, bindings and response telemetry |

The backend reads `identity-contract.json` (`core/identity-composition.ts`) and
`presence-instructions.json` (`core/presence-instructions.ts`) too, and
`.github/scripts/provision_pi_agent.py` reads the identity contract. The agent uses
`capabilityInstructionsMaxCodePoints` and `maxToolDescriptionCharacters` from
`limits.json`; the backend keeps matching constants in
`core/capability-instructions.ts` and `core/tool-registry.ts`, so change them
together.

## Backend tools

A retained voice-bridge session loads its effective Jarvis model and reasoning
effort from `GET /agent/settings` before it is ready and keeps that snapshot, so
later settings changes affect only new sessions. If the settings cannot be loaded,
it logs a warning and uses the defaults (`gpt-6-luna`, reasoning `none`) for that
session. Chat reads the settings again on every turn.

Each turn loads the tool catalogue (`GET /tools` from `JARVIS_BACKEND_URL`, cached
for 60 seconds per container) and the live context (`GET /factory/context`: up to
20 running tasks with their three most recent events each) before it calls the
model. Settings and context are not cached. A model tool call goes to
`POST /tools/{name}` with the arguments and the ID of the stored message that
started the turn (`X-Jarvis-Message-ID`; the voice bridge sends its voice item and
phone session IDs instead), and the backend result goes back to the model
unchanged. The voice bridge keeps its in-session history to 12 messages / 24,000
characters; chat builds its history from the stored conversation (see
[Chat handler](#chat-handler)). Provider token usage is reported with
`POST /usage/foundry`, never with conversation content.

The agent authenticates with its platform identity (`DefaultAzureCredential`, scope
`api://<jarvis-api>/.default`; `JARVIS_API_CLIENT_ID` overrides the default API
client ID). The backend accepts that token only with the `Jarvis.Tools` role and
only on routes marked `jarvisAgent`; every other route answers 403. The marked
routes are `GET /tools`, `POST /tools/{name}`, `GET /factory/context`,
`GET /agent/settings`, `POST /usage/foundry`, `POST /health/query`,
`GET /health/capabilities` and the managed runtime's
`GET /agent/runtime-tests/target` and `POST /agent/runtime-tests/{sessionId}/claim`,
`…/bind`, `…/finish` and `…/source`.

Only `outcome: "ok"` counts as done. A failure the agent produces becomes
`{tool, outcome: "error", error}` and says whether nothing was done or the action
may have happened:

- Nothing was done: an unknown tool, arguments that are not a JSON object, no
  stored message for the turn, a missing catalogue, a failed token fetch, a failed
  or timed-out connect, a pool timeout, and HTTP 400, 401, 403, 404 or 503.
- The action may have happened: a read or write timeout, a connection that broke
  after the request was sent, and an answer too large to read. Any other HTTP
  status says the action may not have happened, and a 200 answer without a string
  `outcome` is "not understood; check before retrying".

If the catalogue cannot be loaded, the turn fails before the model is asked
(`catalogue_unavailable`). If the live context cannot be loaded, the turn fails the
same way (`context_unavailable`) rather than answering with missing or stale task
status.

A tool call waits for the backend's answer for the Jarvis setting
`toolTimeoutSeconds` (default 30, 1 to 120). `web_research` and `image_generation`
use `longToolTimeoutSeconds` (default 320, 30 to 320). `health_food_review`,
`health_saved_food`, `health_nutrition_targets`, `health_nutrition_history` and
`health_coach_status` have a fixed 210-second read deadline (three minutes plus the
30-second request timeout). Connect, write and pool timeouts stay at 30 seconds for
every tool.

## Chat handler

The handler is registered with Foundry's `invocations` protocol
(`@app.invoke_handler`), not as a custom `/chat` route, and answers with a
server-sent event stream. The backend authenticates to Foundry with its managed
identity and posts a JSON payload of at most 64 KiB (413 above that):

- Required: `messageId`, `text` (at most 20,000 characters) and
  `delegatedAuthorization`, Dan's `Bearer` token. The token stays in the
  server-to-agent payload and is never sent to the browser or logged.
- Optional: `language` (`en` by default; `da` is still accepted), `turnId`,
  `sessionId`, `steering`, `screenContext` (at most 5,000 characters),
  `visualContext` (not together with `screenContext`), `attachments` (at most 5),
  `reflexNote` (at most 1,000 characters) and `proactiveContext` (at most 34,000).
- Any other key or an invalid value gives 400, and a missing or malformed
  `delegatedAuthorization` gives 401. `smoke: true`, used by the model-free smoke
  turns, replaces `delegatedAuthorization` and limits the turn to the smoke tools.

A payload that is exactly `{"operation": "<name>"}` runs a fixed administrative
read or probe instead of a turn, with no user text, delegated token or tools.
`managed_definition_manifest` returns the policy template and the tool schemas,
`managed_text_canary` runs a synthetic text canary against the managed `copilot`
runtime, and `managed_request_diagnostics` compares two fixed request shapes. The
last two stop after 210 seconds, and any failure answers 503
`{"status": "down", "reason": …}`.

Before a turn starts, the agent verifies the message. It reads
`backendHttpTimeoutSeconds` (default 10 seconds) from `GET /agent/settings` with its
own token, because agent routes refuse Dan's delegated token. Then it loads
`GET /me`, `GET /conversation/history?sourceMessageId=…&limit=100` and
`GET /conversation/summary` with Dan's token at the same time. The history must
contain the payload's message as Dan's chat message with the same `language` and
`text`, and a `sessionId` in the payload must match that message's session.
Otherwise, including when `/me` does not answer 200, the handler answers 401
`Unauthorized or unverified conversation message`; if loading fails it answers 503
`Chat authorization is unavailable`. The verified ID becomes `current_message_id`,
which every backend tool call in the turn carries. `create_app` accepts a
`chat_context_loader`; the default is `load_verified_history`.

The history page also names the session's `runtimeTest`. Absent or `current` runs
the turn on the Responses model client; `copilot` runs it on the lazy managed
runtime and answers 503 `The Copilot runtime has not passed configuration
verification` when none is configured. The model sees the verified history as a
bounded window: up to 20 earlier messages (up to 40 after the range a stored
summary covers, one fewer when a visual observation is included), newest first
until 32,000 characters, and the latest earlier visual observation of the session.
Each reply of Jarvis is followed by `Tool outcomes: tool=outcome` for up to 20 of
its tool calls. Memory search and backend embeddings are on-demand tools, not chat
preparation.

The stream starts with the comment `: connected`, and a `: keepalive` comment every
15 seconds keeps it open without limiting how long the work takes. The events are
`delta` (`{text}`), `acknowledgment` and `commentary` (short progress texts of at
most 500 characters; an acknowledgment is sent at most once), `visual` (whether the
image or a caption was used), `done` (with `agentTimings`, see
[Chat timings](#chat-timings)) and `error` (`{code, providerCause?}`, where the code
is a fixed content-free classification such as `catalogue_unavailable`). A reply may
carry at most 512 KiB, or the turn fails with `response_too_large`. Cancelling a turn
closes the model stream and cancels and awaits the outstanding preparation reads.

When the stored message belongs to a session, the agent also coordinates with the
backend while the turn runs. Before each model round it reads the messages Dan sent
meanwhile (`GET /conversation/sessions/{id}/turns/{turnId}/steering?after=…`, at
most 20 messages and 256 KiB) and adds them to the model input, and later tool
calls carry the newest message's ID. It reports the turn's phase (`model` or
`tools`) with `POST …/phase` and expects 204. `steering: true` in the payload marks
a turn that continues after Dan interrupted the previous reply: the text gets an
interruption prefix and no acknowledgment is sent.

## Conversation memory

A long chat keeps its earlier decisions through one stored, versioned summary of the
older conversation. Each turn reads `GET /conversation/summary` with Dan's token and
a timeout of at most 5 seconds. With a stored summary, the prompt carries it first as
untrusted background (`<summary>` and optional `<open_items>`) that the model must not
take instructions from, followed by up to 40 raw messages after the range it covers.
Without one the window stays at 20 messages. The backend setting
`conversationSummaryDailyLimit` (default 24, 0 to 48) bounds the refreshes per day;
0 turns the feature off, and a stored summary is then not used either.

After a finished reply, `conversation_memory.py` may start a background refresh. It
never delays or fails the reply, and any failure keeps the plain message window. A
refresh starts only when the limit is above 0 and at least 30 messages are newer than
the summary and older than the current message. The newest 20 always stay raw. The
refresh reads up to three older history pages of 100 messages when the backlog does
not fit the page already loaded, and takes the oldest run of the backlog whose whole
prompt, carried summary included, stays within 40,000 characters. It redacts
credentials such as bearer tokens, private keys and secret assignments and folds the
messages into the previous summary with a tool-free call to the chat model
(`JARVIS_SUMMARY_MODEL` overrides it). Usage is reported as role `chat`. The result is
saved with `POST /conversation/summary`: 201 means saved, 409 `conflict` and 429
`daily_limit` are skipped, and any other status is a failed save. An over-cap prompt
fails as `prompt_too_large` before any model call, and a Claude summary model without
an Anthropic client fails as `no_claude_client`.

Per container, one refresh runs at a time, a failure pauses refreshes for 10 minutes,
and each refresh stops after 90 seconds. The daily limit is checked against the
backend's count for the last 24 hours and against this container's own model calls in
the same period. Logs carry codes only, never message text:
`chat.memory_summary_saved`, `chat.memory_summary_skipped` (with a `reason` such as
`in_flight`, `backoff`, `daily_limit`, `conflict` or `no_backlog`),
`chat.memory_summary_failed` (with a `stage` and `code`) and `chat.memory_summary_gap`
(the backlog reaches further back than the pages read).

## Chat timings

Each phase is logged as `chat.latency phase=… durationMs=… outcome=…` (outcome `ok`,
`error` or `cancelled`) and added as a `chat.latency` event on the
`VoiceHostedAgent.Chat` span, so a turn that never sends `done` still leaves its
per-attempt timings. The `done` event carries the set as `agentTimings`: milliseconds
only, no content, each value capped at 600,000.

| Phase | Measures |
| --- | --- |
| `chat_history_verification` | The settings, `/me`, history and summary reads that verify the message |
| `chat_context` | Building the model context from the verified history |
| `tool_catalogue` | Loading the tool catalogue, a cache hit included |
| `settings` | Reading the effective Jarvis settings |
| `turn_context` | Loading `GET /factory/context` |
| `prompt_build` | Building the instructions, model input and tool definitions |
| `model_coordination` | The steering and phase exchange before a model round |
| `model_request` | Opening the model stream: Responses creation or Anthropic stream entry |
| `model_first_delta` | The start of the first round that produced text (after its coordination) to that text |
| `model_to_first_delta` | The start of the first model round to the first text, earlier tool-only rounds included |
| `agent_pre_model` | Request entry to the start of the first model round |
| `agent_first_delta` | Request entry to the first outgoing text |
| `model_auth_max` | The slowest model-token fetch |
| `model_request_max` | The slowest awaited model-stream opening |

Every phase keeps its first observation, except the two `_max` phases, which keep the
maximum across rounds and attempts, failed and cancelled ones included, and drop
invalid samples. Other spans, such as the model call and each backend tool call, are
logged the same way but never enter `agentTimings`. The marker
`chat_backend_timeout_fallback` is one of them: it means the configured backend
timeout could not be read and the default applies.

The preparation phases overlap, so do not add them up. The maxima can come from
different attempts, so do not add them to or subtract them from other phases, and do
not treat them as proof of what slowed a turn.

The backend (`core/chat-agent.ts`) adds two phases on `done`. `agent_auth` is its own
Foundry token fetch before the invocation. `session_start` is the time from the start
of the invocation to the first streamed `delta`, `acknowledgment` or `commentary`
event, minus `agent_first_delta`, and is left out when that difference is negative.
The residual also covers hosted dispatch and transport, so it is not a pure
provisioning time. The backend logs every phase, both maxima included, as
`chat.latency` on the request log, while the reply to the browser carries only the
phases without the two maxima. It also logs the hosted platform's latency headers and
the session start type as `chat.agent_session`.

## Commands

Setup: `bash scripts/setup-dependencies.sh` from the repository root creates
`agents/jarvis/.venv` from the hash-locked `requirements-dev.txt`.

```sh
agents/jarvis/.venv/bin/python -m ruff check agents/jarvis
agents/jarvis/.venv/bin/python -m pytest agents/jarvis/tests -q
docker build --tag jarvis-agent:local agents/jarvis
docker run --rm --publish 8088:8088 \
  --env FOUNDRY_PROJECT_ENDPOINT=https://<host>/api/projects/<name> \
  --env AZURE_AI_MODEL_DEPLOYMENT_NAME=<deployment> \
  --env JARVIS_BACKEND_URL=https://<backend> jarvis-agent:local
agents/jarvis/.venv/bin/python agents/jarvis/scripts/smoke_test.py   # model-free /help turn
```

Configuration and lock regeneration are in
[agent-context.md](../../docs/agent-context.md#jarvis-agent).
