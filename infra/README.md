# Infrastructure

For authorised setup or repair, `bootstrap.ps1` uses the operator's Azure and
GitHub CLI sign-ins. It provisions both name-only and immutable-ID OIDC subjects
for `main` and records non-secret deploy references in `bootstrap.output.json`.
Do not copy environment IDs into docs or run bootstrap as a coding agent.
The [Deploy workflow](../.github/workflows/deploy.yml) applies `main.bicep` from
GitHub Actions using the `main` OIDC identity.

See the [Azure constraints](../docs/agent-context.md#azure) and
[architecture](../docs/architecture.md).

## Backend diagnostic access

The backend managed identity uses **Log Analytics Data Reader** at the existing workspace, with a version 2.0 condition allowing only the backend app's rows in **ContainerAppConsoleLogs_CL**. Other apps and tables are outside this grant. Log retention stays at 30 days.

The Bicep parameter **backendLogAccess** accepts **off**, **grant** (assignment only) or **enabled** (assignment and reader). Production parameters select **enabled**. For first activation, apply the scoped assignment, read it back and verify the backend identity can read its own records and cannot read known records from other apps or tables. The existing deploy preflight reports identity and schema metadata. Empty negative controls do not establish isolation. **off** disables the tool; remove the role assignment explicitly to revoke it after an incremental deployment.

## Authentication after remote image builds

The backend and hosted-agent Deploy jobs obtain a fresh GitHub OIDC assertion
through the existing pinned `azure/login` action after each image build and push to ACR (built on the GitHub runner) and
immediately before reading its manifest digest. The action uses the same existing
client, tenant and subscription; permissions, image tags, digest guards, deployment
readiness and release receipts are unchanged. Failed login or metadata resolution
stops the job before image deployment. There is no automatic build/write retry,
admin credential fallback or new secret.

The [OIDC flow](https://raw.githubusercontent.com/Azure/login/a641126d1b8aa4d1fa005f4f92df94a3a4c4c906/src/Cli/AzureCliLogin.ts)
does not depend on refreshing the pre-build assertion. A generic registry
authentication error does not distinguish expiry, authorization or connectivity.
Keep raw tokens and debug authentication logs out of deployment evidence.

## Application alerts

The email action group and budget notifications remain. The backend still writes
`jarvis.alert` traces, but Bicep does not create log-alert rules for credential
expiry, deployment failures or sandbox crashes.

## Required deployment inputs

`main.bicep` requires `backendIdentityResourceId`, `sqlAdminGroupObjectId`,
`piAgentConfiguration`, `foundryNameTimestamp`, `budgetContactEmails`, and
`terraChatCapacity`. The Deploy workflow reads
the comma-separated addresses from the `JARVIS_BUDGET_CONTACT_EMAILS` GitHub
secret and writes a protected temporary parameters file; do not put addresses
in the repository. These addresses are used for budget notifications.
`piAgentConfiguration` is a secure object with the PI agent name, MCP secret,
GitHub token and fingerprint, Azure MCP URL and client ID, and monthly cap.
[`deploy_bicep.sh`](../.github/scripts/deploy_bicep.sh) builds it with
[`pi_backend_configuration.py`](../.github/scripts/pi_backend_configuration.py)
from the running backend app's PI environment and Container App secrets, so an
ordinary revision keeps PI. The script fails when that configuration is
incomplete or invalid, and the object is empty before the first backend app
exists. It goes into a protected temporary parameters file; never put its values
in the repository, in `main.parameters.json` or in logs.
`liveTrialConfiguration` is an optional, non-secret object with the two
deployment names of the experimental Live 1.2 trial.
[`live_trial_configuration.py`](../.github/scripts/live_trial_configuration.py)
reads `JARVIS_LIVE_TRIAL_DEPLOYMENT` and `JARVIS_LIVE_TRIAL_BACKEND_DEPLOYMENT`
from the running backend app, and Bicep re-applies them only when both are set.
An environment without the pair, or one where the owner removed it, stays off.
A half-set, malformed or Realtime-named pair fails Deploy instead of being
dropped. Bicep never creates the Live deployment.
`backendImage` is optional: empty skips the backend app,
which the Deploy workflow uses only before ACR holds the first backend image.
The workflow takes the IDs from `bootstrap.output.json` and deploys as
`jarvis-infra`.

### Terra main-chat rollout (#1337)

[`main.bicep`](main.bicep) deploys `gpt-6.1-terra` version `2026-10-26` as
GlobalStandard. [`main.parameters.json`](main.parameters.json) requests 600
capacity units (600K TPM) via `terraChatCapacity`. The
[deployment automation guide](https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/automate-quota-deployments)
defines the unit; the [region matrix](https://learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/models-sold-directly-by-azure-region-availability)
does not prove available subscription quota. Measure context via `pi.turn`
`inputTokens` before proposing a lower limit. Deploy, not offline Bicep CI,
validates Azure's current limits. If Azure rejects an allocation, do not change
quota, region, SKU or permissions without approval.

Normal Chat uses the serving [PI agent definition](../docs/architecture.md#the-two-foundry-agents),
not the legacy hosted-agent Chat setting. A Bicep parameter is not proof of the
serving version. Use the owner [readback procedure](../docs/agent-context.md#verify-the-live-agents-read-only)
when explicitly authorised.

GlobalStandard is [metered per token](https://learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/deployment-types),
not reserved capacity. Budget notifications are not a hard cap or permission
to increase spend.

Microsoft's 26 October [Terra announcement](https://techcommunity.microsoft.com/blog/azure-ai-foundry-blog/gpt-6-1-terra-now-generally-available-in-microsoft-foundry-build-agents-that-see/4567769)
publishes these Global Standard list rates in USD per million tokens:

| Context tier | Input | Cached input | Cache writes | Output |
| --- | ---: | ---: | ---: | ---: |
| Short | $1.00 | $0.05 | $1.25 | $5.00 |
| Long | $2.00 | $0.10 | $2.50 | $7.50 |

See [Azure pricing](https://azure.microsoft.com/en-us/pricing/details/azure-openai/)
for public rates. Account pricing and the context-tier billing threshold are not
verified here.

For image generation, the backend reads the global **Image prompts** role on every request.
It defaults to `gpt-6-luna`. Codex selects the image rendering model separately.

Foundry resource names use the 14-digit UTC timestamp (`yyyyMMddHHmmss`) in
[`main.parameters.json`](main.parameters.json). Keep it pinned in normal Deploy:
a new value creates a different account and project. Change it only for an
authorised rebuild after the previous account is removed.

### Foundry model deployments

[`main.bicep`](main.bicep) deploys Foundry account model deployments
incrementally in a serialized `dependsOn` chain: `gpt-realtime-2.1`
(`GlobalStandard`, capacity `10`), `MAI-Transcribe-2-Streaming` (`Microsoft`,
`2026-08-06`, `GlobalStandard`, capacity `10`), `text-embedding-3-small`,
`text-embedding-3-large`, `gpt-6-luna` (`GlobalStandard`, capacity `300`),
`gpt-6.1-terra` (`GlobalStandard`, `terraChatCapacity`), `decision-1`, and
`decision-1.1`. Obsolete `gpt-6.2-astra` and `gpt-6.2-sol` deployments are
absent from the template so Incremental Deploy will not recreate them, while
existing rollback or separately managed account deployments (such as
`gpt-live-1` and `gpt-6.3-astra-2026-12-11`) remain untouched.

### Decision deployment

[`main.bicep`](main.bicep) deploys `Microsoft-Decision-1.1` version `1` (format `Microsoft`) as
the Foundry deployment `decision-1.1` (GlobalStandard, capacity 60) and wires
`JARVIS_DECISION_DEPLOYMENT_NAME` to `decision-1.1` on the backend container app
after the deployment is provisioned. The existing `Microsoft-Decision-1`
(`decision-1`) deployment remains intact in Bicep for rollback while migrating.
The backend uses the configured deployment when Settings select the Microsoft
[Decision](../docs/architecture.md#stack-overview) provider; Jev remains the
default. The deployment name cannot contain "microsoft", a reserved word. The
Bicep comment records the model's quota as 60 requests per minute. As with
Terra, Deploy validates Azure's current limits, not offline Bicep CI.

## GitHub vault setup

The configured private GitHub vault is Jarvis's long-term knowledge source.
Install the existing Jarvis GitHub App on that vault with Contents read/write.
Select only the vault when GitHub offers repository selection. The backend
verifies `push` webhook signatures and indexes the vault at startup.

No personal access token, Microsoft Graph permission or Azure role is needed.
A missing App installation leaves vault indexing and writes unavailable.

## Vault mirror setup

The mirror is opt-in and requires the core infrastructure to be deployed first.
Before enabling it, install the existing GitHub App on the private vault
repository with Contents read/write permission, set the non-secret repository
variable `JARVIS_GITHUB_APP_ID`, and ensure the companion mirror image is
available from `apps/vault-mirror/Dockerfile`. The job tolerates missing
Key Vault secrets at deployment time; its credentials are read at run time.

Install the [official Obsidian Headless CLI](https://github.com/obsidianmd/obsidian-headless)
only to create the auth token, then run `ob login`. Do not run `ob sync-setup` or
`ob sync` on a computer that runs desktop Obsidian Sync. The live Obsidian
service and CLI behavior remain unverified against the live service.

From the repository root in Windows PowerShell 5.1, sign in to the expected
Azure subscription with `az` and authenticate `gh` to this repository, then
run:

```powershell
& .\infra\setup-vault-mirror.ps1
```

The script asks for the vault name, optional encryption password, policy JSON
and change caps. Enter the Obsidian token at the hidden prompt, or explicitly
confirm reading the CLI's own token file. It sends credential values directly
to Key Vault over HTTPS without writing them to disk, and confirms only secret
presence and version. It temporarily grants the signed-in owner Key Vault
Secrets Officer only if the exact-scope assignment is not already present,
then removes only the assignment it created, including on failure. It sets the
write-back repository variable to `dry-run` and stores the selected caps as
non-secret repository variables; it never turns on the mirror switch. If an
unencrypted vault no longer needs an old password secret, remove that old
secret separately after confirming the vault's encryption state.

After the setup script completes and the image Dockerfile is on `main`, set
repository variable `JARVIS_VAULT_MIRROR_ENABLED` to `true` and manually
dispatch **Deploy** from `main`. The workflow builds a digest-pinned image
before enabling the Bicep resources. While that switch is true, a missing
Dockerfile, image, digest, App ID or invalid cap fails the infrastructure job
before Bicep; the release cannot silently call a partial result successful.
Leave `JARVIS_VAULT_MIRROR_WRITE_BACK` as `dry-run` for initial runs.

Review the Deploy **Deterministic runtime readiness** job. With the switch on
and a deploy that applied infrastructure (or follows a release that was not
accepted), the read-only probe verifies the schedule, digest-pinned image, one
fresh terminal execution and the runner's bounded outcome summary. A
backend-only deploy after an accepted release skips the probe and records a
notice, because the mirror image and job did not change. It starts no
manual execution and changes no resource. An ordinary `needs-attention`
outcome is printed as a warning; `needs-attention / guard-tripped` fails
readiness because the planner applied nothing. Missing executions,
configuration drift, auth failure and other failed outcomes also fail.

When the summary is `guard-tripped`, read its `guardReasons` and proposed
directional counts. Ordinary cap overflow no longer trips: it drains as a
bounded batch. A remaining guard is a hard source-loss/safety condition, not a
reason to guess at a larger cap. Any policy change still requires a separate
owner-reviewed production decision and Deploy.

The same owner-side check is:

```sh
python .github/scripts/vault_mirror_probe.py \
  --subscription <subscription-id> \
  --resource-group <resource-group> \
  --write-back on \
  --max-changed 25 \
  --max-deletes 3 \
  --wait-seconds 1200
```

This command reads Container Apps configuration, the dedicated user-assigned
identity/client ID, executions and allow-listed logs only. It never prints a
vault note, conflict path or credential. It confirms the job's ACR identity
and required runtime settings. The 1,200-second wait covers the ten-minute
schedule interval, the eight-minute replica timeout and two minutes for the
terminal log to become readable. A shorter positive wait is rejected because
it cannot prove a fresh scheduled execution had enough time to finish. The
first execution's fixed auth/policy reason remains the proof that Key Vault
secrets were readable. Also
review the authenticated Jarvis Status page for counts, last run/outcome and
safe read-failure reasons. **No status yet** is evidence about the status
document only; it is not proof the job is off. Do not enable write-back until
the initial dry runs are clean and the status indicates no unresolved conflicts
or credential matches. To go live, set
`JARVIS_VAULT_MIRROR_WRITE_BACK` to `on`, keep conservative caps in
`JARVIS_VAULT_MIRROR_MAX_CHANGED` and `JARVIS_VAULT_MIRROR_MAX_DELETES`, then
dispatch **Deploy** again.

To roll back writes without stopping reads, set
`JARVIS_VAULT_MIRROR_WRITE_BACK` back to `dry-run` and dispatch **Deploy**
again. The scheduled job remains active but does not write changes to Obsidian.

To stop the mirror, explicitly set `JARVIS_VAULT_MIRROR_ENABLED` to `false` and
dispatch **Deploy** from `main`. The deployment deletes the scheduled
job, its dedicated identity and that identity's role assignments. The private
state/status containers remain in the existing storage account so the state
can be recovered if the mirror is enabled again. Do not delete those containers
unless the owner has separately backed up the state and approved permanent
teardown.
Deploy retries the idempotent teardown on every later infrastructure run while
the switch remains explicitly `false`; a push-triggered teardown failure emits a
warning and does not block the rest of infrastructure deployment.

## Google Calendar, Gmail and Drive setup

After the approved core deployment, Dan creates an OAuth **Desktop app** client
in Google Cloud Console, enables the Gmail, Calendar and Drive APIs, and publishes the
consent screen **In production**. From Windows PowerShell 5.1 at the repository
root, run `& .\infra\setup-google.ps1`. If a new scope is added, Dan must add it
under Google Auth Platform **Data Access** and rerun the script to re-consent
and replace the Key Vault refresh token. The PKCE loopback flow stores the OAuth
client ID, client secret, and refresh token only in the deployed Key Vault, then
removes the temporary Key Vault Secrets Officer assignment. It sets
`JARVIS_GOOGLE_TIME_ZONE` as a nonsecret GitHub Actions variable; deploy `main`
afterwards to enable the tools. The setup script lists the required consent scopes.

**Google Drive (#2414).** The Drive tools need two more scopes:
`https://www.googleapis.com/auth/drive.readonly` (search and read) and
`https://www.googleapis.com/auth/drive.file` (only the files Jarvis creates,
such as the Jarvis folder and the mail attachments filed in it). Jarvis never
asks for the full `drive` scope. A sign-in from before these scopes keeps Gmail
and Calendar working; each Drive tool then answers `needs_consent`. To connect
Drive once:

1. In Google Cloud Console, open the Jarvis project and enable the **Google
   Drive API** (APIs & Services → Library).
2. Under Google Auth Platform → **Data Access**, add the two Drive scopes above.
3. From Windows PowerShell 5.1 at the repository root, run
   `& .\infra\setup-google.ps1`, sign in as the owner and allow every listed
   permission. The script replaces the `google-refresh-token` secret.
4. Drive works after the backend's next access-token refresh, within an hour;
   restart the backend revision to make it immediate.

Drive caps are environment variables with defaults:
`JARVIS_GOOGLE_DRIVE_MAX_FILE_MB` (20, the largest file read or filed),
`JARVIS_GOOGLE_DRIVE_MAX_PDF_PAGES` (100, PDF pages read per file) and
`JARVIS_GOOGLE_DRIVE_DAILY_DOWNLOAD_MB` (200, bytes downloaded from Drive and
Gmail attachments per UTC day, counted per backend process).

## Apple Maps server setup

The `apple_maps` tool answers a route between two given places and a named place search on the backend when it has an Apple Maps key, so they work with no iPhone open. It uses the Apple Maps Server API, included in the Apple Developer Program membership (25,000 calls a day per team, shared with MapKit JS; no paid tier). Dan does this once:

1. In the Apple Developer account, under Certificates, Identifiers & Profiles → Identifiers, create a **Maps ID** (for example `maps.<reverse-domain>.jarvis`).
2. Under Keys, create a key with **MapKit JS** enabled and configured for that Maps ID. Download the `.p8` file (it can be downloaded only once) and note its 10-character Key ID. The Team ID is shown under Membership.
3. Store three Key Vault secrets in the deployed vault, each from a protected file with `az keyvault secret set --vault-name <vault> --name <name> --file <file> --output none`: `apple-maps-team-id` (Team ID), `apple-maps-key-id` (Key ID) and `apple-maps-private-key` (the whole `.p8` PEM). Delete the local files afterwards.
4. Set the GitHub Actions variable `JARVIS_APPLE_MAPS_SERVER_ENABLED` to `true` and deploy `main`. The deploy adds the three Key Vault references to the backend as `APPLE_MAPS_TEAM_ID`, `APPLE_MAPS_KEY_ID` and `APPLE_MAPS_PRIVATE_KEY`.

Leaving the variable unset or `false` removes the references and keeps Maps iPhone-only, as before. A malformed key stops backend startup with a configuration error that names the setting, not its value. To rotate, write the new key to `apple-maps-private-key` (and `apple-maps-key-id`), then restart the backend revision; revoke the old key in the Apple Developer account afterwards.

## Web search setup

The `search_web` tool looks things up through Tavily. The deploy always adds one Key Vault reference, the secret `tavily-api-key`, to the backend as `TAVILY_API_KEY` (the reference is unconditional, so **the secret must exist in the vault before you deploy**, or the deploy fails). Store it from a protected file with `az keyvault secret set --vault-name <vault> --name tavily-api-key --file <file> --output none`, then delete the file. An empty or invalid key does not stop the backend: it starts and `search_web` reports that search is unavailable. Jarvis stops calling Tavily once it has used 2,000 provider credits in a UTC month or 150 in a UTC day (a basic search costs one credit; pay-as-you-go applies after Tavily's 1,000 free monthly credits); change the limits with the optional environment variables `JARVIS_WEB_SEARCH_MONTHLY_CREDIT_CAP` and `JARVIS_WEB_SEARCH_DAILY_CREDIT_CAP`. To rotate, write the new key to `tavily-api-key` and restart the backend revision.

## Azure access through PI

The Azure MCP app keeps its system-assigned identity and Contributor at the
Jarvis resource group. `grant-azure-mcp-inventory-reader.ps1` assigns the
built-in Reader role at the subscription for resource inventory, after checking
the current subscription, the deployed app identity and inherited assignments.
The infra setup script does not perform this independent role assignment.
The MCP image uses an exact allowlist of pinned 3.0.0 tools: subscription and
resource-group inventory, Container Apps inventory, existing storage account
and blob reads, container creation, Monitor metrics and resource-health reads,
and Monitor workbook list/show/create/update. Group resource listing takes one
resource group, so whole-subscription inventory visits each group. Storage
Blob Data Contributor is scoped to the existing Jarvis storage account. The
backend's separate `read_backend_logs` diagnostic tool remains the bounded,
sanitized log path; raw Log Analytics queries are not exposed through Azure MCP.
This is an MCP tool-surface boundary, not identity-level log isolation: the
Azure MCP subscription Reader and resource-group Contributor roles can include
workspace data-read permissions under Azure's role union.
The pinned Azure MCP Container Apps namespace has only a list tool, so it does
not provide Container Apps get, scale or revision operations.

Azure MCP 3.0.0 does not expose Azure Storage Queue tools. PI's own bounded
Storage Queue tools use the backend identity, which receives Storage Queue Data
Contributor at the existing account's queue service. They list one page of
queues, inspect properties, create queues, send messages, peek, and explicitly
receive messages. Peek never leases or changes visibility; receive temporarily
hides messages and returns a pop receipt. Deleting a queue and its messages or
deleting an individual message requires Dan's existing browser confirmation.

### Daily Azure cost report

From 09:00 Copenhagen time the backend queries Azure sequentially per scope for posted charges from the start of the current UTC billing month through report time and posts through the notification outbox without a model turn. The push shows the month and subscription summary; Chat also shows the resource-group share. Each report shares the Usage cache for both scopes, refreshes expired totals over the full period to include billing revisions, and explicitly labels missing permission or unposted data. On transient failures or HTTP 429 throttling it honours Azure retry headers with bounded backoff without re-querying settled scopes; if a scope is still unavailable at 12:00 Copenhagen it sends one labelled fallback (showing any same-month last-known amount with its observation time and period, never mixing months) and continues bounded recovery until 22:00 Copenhagen to send at most one fresh update when both scopes settle.

The resource-group deployment grants Cost Management Reader for the group. Before enabling the subscription total, an authorized subscription administrator can deploy `billing-reader.bicep` at subscription scope with the backend identity's `principalId` as `backendPrincipalId`. The report labels inaccessible scopes explicitly.
