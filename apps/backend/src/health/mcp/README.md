# Hosted nutrition adapter (not registered)

`routes.ts` serves an MCP transport over the existing Health services, so an
approved external MCP client can read and log nutrition. Production does not
register it: `health/composition.ts` calls
`createHealthModules(true, data, undefined, ...)` without a connector, and
`createHealthModules()` with its default `enabled` of `false` returns no
modules.

## Composition

Trusted server code passes a `HealthMcpOptions` as the `connector` argument of
`createHealthModules(true, data, connector)`:

- `auth`: `tenantId`, `apiClientId` and a separate `healthConnectorClientId`.
  Normal configuration loading never sets `healthConnectorClientId`, so the
  root token verifier must receive the same explicit value.
- `resource`: a canonical HTTPS URL without credentials, query or fragment.
  Its path is `/health/mcp` or the temporary alias `/daily/mcp`, which keeps
  connectors registered before the Daily to Health rename working. The
  configured path decides which one is served, with its metadata at
  `/.well-known/oauth-protected-resource<path>`.
- `nutrition`: the handlers from `createNutritionHandlers`.
- `writesEnabled`: defaults to `false`. It is a composition setting, never a
  tool argument.

`healthMcpRoutes` throws when the resource is invalid or the connector client
ID is not a GUID or equals the API client ID.

## Authority

The connector accepts only a signed Entra access token for the API audience
that the connector client (`azp`) obtained for the owner. `createTokenVerifier`
allows only the scopes `Daily.Nutrition.Read` and `Daily.Nutrition.Write` for
that client and refuses with 403 a token with any other scope, with `roles` or
with an `idtyp` other than `user`. A nutrition scope on a token from any other
client is refused too. The auth hook accepts the connector principal only on
the connector route; every other route answers 403.

The connector route (POST, GET and DELETE):

- Only GET and HEAD on the metadata path are anonymous. Metadata and
  challenges use the configured resource URL, never the caller's Host.
- A principal from another client gets 403. A Host that differs from the
  resource host, any `Origin` header or any query string gets 400.
- The body limit is 96 KiB. Every request is aborted after 30 seconds or when
  the client disconnects, and responses are `Cache-Control: no-store`.
- The handler is created with `legacy: 'reject'`, so legacy MCP protocol
  versions are refused.

## Tools

Every call is audited and returns a bounded result. A result over the shared
Health limit is refused, not truncated.

| Tool | Scope | Behavior |
| --- | --- | --- |
| `read_nutrition` | Read | `source` is `daily.nutrition.meals`, `.days`, `.favorites` or `.plans`, with an optional date range, `limit` (1 to 400) and `cursor`. Per-day totals come only from retained, non-deleted meals; a nutrient missing from every meal stays unknown and a partly known total is a lower bound. Favourites and plans are definitions, not eaten meals. |
| `lookup_food` | Read | Exactly one of `components` (DTU Frida estimate) or `savedName` (an owned favourite or alias, then an exact historical meal name). A saved match keeps its stored quantities, unknowns and provenance. No match returns `empty`; it never falls back to Frida and never logs food. |
| `read_food_preferences` | Read | At most 50 canonical favourite IDs. Each is `not-set` (revision `"0"`), `available` (like or dislike) or `cleared`. |
| `log_food` | Write | Logs the requested eaten food directly. |
| `correct_food` | Write | Corrects one owned intake by its exact idempotency key and current revision. |
| `delete_food` | Write | Soft-deletes one owned intake by its exact idempotency key and current revision. |
| `manage_saved_food` | Write | `save_favorite` (from an owned intake or a supplied definition), `save_plan` (3 to 50 entries from owned favourites), `delete_plan` (soft delete) or `set_feedback` (`like`, `dislike` or `null` to clear a canonical favourite). It never logs intake. |

The write tools exist only when `writesEnabled` is true; the metadata then also
advertises `Daily.Nutrition.Write`. No tool exports to or changes Apple Health.

## Writes and retries

A write from the scoped owner connector is the request itself. The adapter
shows no second review form, and the storage layer still enforces revisions and
idempotency. Supplied nutrients carry the provenance `chatgpt-supplied` with
`independentlyVerified: false`.

- Revisions are decimal strings. `"0"` means a new record on `save_favorite`,
  `save_plan` and `set_feedback`; every other change needs the current
  revision.
- `log_food` retries keep `operationId` unchanged. The idempotency key is
  `mcp:<client ID>:<operationId>`, the record ID derives from the owner and
  that key, and a retry that omits `occurredAt` reuses the stored occurrence
  time. A different operation ID is a different intake.
- `save_favorite` and `save_plan` derive the record ID from the owner, client,
  operation and operation ID.
- Receipts contain whitelisted fields only. When a receipt or the audit write
  fails after a write, the error says the write may have committed: retry the
  same operation, key and revision, never a new intake.

## Audit

`createToolCallStore.recordHealthMcp` writes one `dbo.tool_calls` row per call,
including refusals and errors: the request UUID in `connector_request_id`, the
tool name prefixed `daily_mcp_`, a redacted argument and result, and the
outcome (`ok`, `refused` or `error`). The row has no message ID; migrations
0049 and 0050 allow that only for these seven tool names. Without audit
storage the adapter executes nothing. Rolling back either migration refuses
while connector audit evidence, used revisions or retained clears exist.

## Checks

The adapter has no automated tests of its own. `npm run build` and
`npm run lint` check it with the rest of the backend. Nothing here has run
against a real MCP client, Entra sign-in or a phone, so ChatGPT compatibility,
account linking and deployed OAuth are unverified. Nothing in the repository
creates the Entra client, scopes or grants the connector needs.
