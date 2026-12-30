# Vault mirror runner

This runner performs one reconcile run around the pure planner in `src/engine`.
It uses Obsidian Headless Sync, GitHub's Git Data API and Azure Key
Vault/Blob Storage. In production it runs as a Container Apps job every ten
minutes and has been connected to the live vault since 20 October 2026. Writing
back to Obsidian has been `on` since 22 October 2026, and the scheduled task on
the owner's computer was unregistered on 21 October 2026, so this runner is the
only vault sync route. Whether an upload reached a second device is visible only
on that device.

## Run the checks

From the repository root, using the pinned Node/npm versions:

```sh
npm ci
npm run build:vault-mirror
npm run typecheck:vault-mirror
npm run lint:vault-mirror
npm run test:vault-mirror
docker build --file apps/vault-mirror/Dockerfile --tag jarvis-vault-mirror:local .
```

The reusable component workflow runs the checks, builds the image without
pushing, verifies `ob --version`, and runs the runner against in-memory fakes
inside the image. Engine changes also select the backend checks. A mirror source
change is an infrastructure input (`.github/scripts/pipeline_impact.py`), so its
release selects `infra`, and `release_state.py` then re-applies backend, web and
the Jarvis agent, runs the PI agent job and waits for a fresh mirror run.
Markdown-only changes select no production part.

When production enables the job, Deploy fails closed if the digest cannot be
built or the mirror configuration is incomplete. Deterministic readiness then
runs `.github/scripts/vault_mirror_probe.py` when that deploy applied
infrastructure or the previous release was not accepted (a backend-only deploy
after an accepted release skips it with a notice): it verifies the ten-minute
schedule, waits for a fresh terminal execution and prints only the runner's
fixed-count terminal JSON. An ordinary `needs-attention` (`conflict`,
`secret-match` or `upload-paused`) is a warning, but
`guard-tripped` is a readiness failure because the all-or-nothing plan applied
nothing. No execution, configuration drift, `failed` or missing logs also
fails readiness. It starts no job and changes no secret, policy or state.

## Runtime

`node apps/vault-mirror/dist/main.js` performs one run and exits. The image
defaults to that command. Required non-secret environment: `KEY_VAULT_URI`,
`AZURE_CLIENT_ID`, `GITHUB_APP_ID`, and `VAULT_MIRROR_STORAGE_URL`.
`VAULT_MIRROR_WRITE_BACK` is `dry-run` unless its value is exactly `on`.
`VAULT_MIRROR_MAX_CHANGED` defaults to 25 (hard maximum 100) and
`VAULT_MIRROR_MAX_DELETES` defaults to 3 (hard maximum 10).

Each run reads `obsidian-auth-token`, `obsidian-vault`,
`obsidian-vault-password` (optional), `vault-mirror-policy`, and
`github-app-private-key` from Key Vault using the job's managed identity. The
GitHub App installation token is restricted to the vault repository and
`contents:write`. Before it takes the state lease, every run verifies that
`DanAakesen/vault` is private and that its default branch is `master`; otherwise
it reports `repo-not-private`. No credentials, Key Vault references or owner
policy are part of the image or repository.

The state container is `vault-mirror-state`; its `state.zip` blob holds the
working copy, Headless Sync configuration, common-base content, pending
write-back, change records and late saves. Runs take a blob lease, verify the
archive checksum and 64 MiB cap, and upload state under the active lease, each
save on the ETag of the one before; without one, no further save is made. A run
that writes to Obsidian saves state before the upload and again at the end. The
archive is
preflighted before GitHub or Obsidian writes. An oversized or corrupt archive
reports the existing `state-corrupt` reason with `needs-attention`; the shared
status schema and Status-page explanation remain unchanged. Status is written
to `vault-mirror-status/status.json` using the strict shared contract. Logs use
an explicit allow-list of run ID, outcome, fixed reason, duration, counts,
guard-reason enums and proposed changes/deletes per direction. No note path is
included.
Conflict paths appear only in private status, never in logs.

The working copy and configuration home use fixed absolute paths below the
container's temp directory on every run. After taking the lease, the runner
removes and recreates them with mode 0700, then restores their archived contents.
This keeps the `vaultPath` saved by `ob sync-setup` matched to the path passed to
later commands; setup is not repeated just to compensate for a changing temp
directory.

At startup, the runner best-effort reads the previous status with a five-second
timeout, 32 KiB limit and strict schema validation. Missing or invalid status is
ignored. Its last-success time and failure count seed outcomes before state loads;
after state loads, the runner retains the later success time and larger failure
count from the status and archive, except that a success the archive saved after
the last published status replaces that status's failure count. Busy runs
preserve both values, early failures increment the carried count, and
`ok`/`ok-noop` reset it and advance the success time, but only once the state
archive recording them is saved. If publishing status fails, the runner tries
once more with `failed` / `unexpected`, counts that run once and keeps the saved
success time. Saved work is neither undone nor repeated.

The runner sets `pull-only` before every sync. Each `ob` command uses the
remaining 420-second run budget minus a 90-second reserve for the remaining
snapshot, planning, GitHub, archive and status steps; it is not capped at 60
seconds. If a child times out while the run deadline remains, the runner saves
its current working copy and CLI state. The next invocation starts with another
pull-only sync to reconcile that checkpoint before planning. If the overall run
deadline itself expires, persistence is skipped because its lease signal is
cancelled.

During per-device setup and before each sync, the runner disables attachment
types and synced vault settings, and applies the policy's excluded folders.
The pinned CLI's `--file-types ""` restores its default attachment set, so the
runner explicitly stores an empty `allowTypes` array in that device's CLI config
after `sync-config`; excluded file types are treated as accepted by the source's
filter and are not converted into deletions. `dry-run` never switches to
`bidirectional` and never writes planned changes to the working copy; status
counts show pending write-back. In `on`, it writes planned local files through
temporary files and atomic rename, verifies those paths, uploads, and returns to
`pull-only`.

The working copy is not proof of delivery. Delivery is checked against the CLI's
record of what the server holds (`state.db`, written only from server messages).
A write or delete counts only when that record matches it. Otherwise the run
reports `upload-failed`, keeps it pending and restores the previous bytes, so a
later run compares against Obsidian's content and retries under every guard and
limit; a write that did land arrives with the next pull.

The runner tries to change only its planned notes on the server, but the CLI
sends every difference in the working copy, and it keys files and folders by
composed (NFC) name, reading only one folder per name. Before an upload the
runner therefore leaves it one file per name, at its composed path: the server's
own copy (downloaded into a throwaway copy of the CLI state) of every other note
that differs or is missing, and none for a note the server does not have. It also
recreates the server folders that the files-only state archive cannot keep, and
puts its copy back afterwards. If the download fails, nothing is sent.
A pending write that an earlier version left applied in the working copy is
undone while the server still holds the base, and retried under the limits. A
note that still differs, such as one an earlier version recorded as synced, is
listed with the conflicts as `needs-attention` and is not sent until an edit on
either side settles it; an Obsidian edit then wins over the text that never
reached Obsidian, which stays in Git history.

Pending writes are not replayed first: they are planned and
guarded together with new work before any write or upload, so a tripped guard
changes neither side and keeps the base and pending entries. After the guards
pass, a pending write the server already holds is settled: it becomes the base
without another upload. An unapplied write or delete whose Git source is
unchanged is applied once, and a changed or restored Git source or a newer
Obsidian edit is reconciled from current content, which replaces the old intent.

A note saved again in Obsidian wins over a Jarvis change to it that Obsidian has
not confirmed, even when the text is the same as before. This covers an update
or delete that was sent and never confirmed, and one still waiting: paused, over
a per-run cap, stopped by a guard or held by dry run. For each, the runner
records in `jarvis-uploads.json`, beside the CLI state, the server's copy when
the change was first decided (revision `uid`, spelling and hashes) and what Git
then held. A later revision under the same spelling is a new save when it holds
that copy again, or what both sides had before, line endings aside. The old
text goes back to Git and Jarvis's edit stays only in Git history, and a deleted
note is kept and returns to Git.

Git edits made after the change was decided are merged with the saved text. Where
they cannot be merged, or Git removed the note, Obsidian's text wins and the
note is listed as `needs-attention` / `conflict` on the run that decides it; the
replaced version is in Git history. A decision deferred by a cap or skipped is
made and listed again.

The record is saved before an upload, so a run that dies still has it, and
dropped once the change is no longer wanted. It names the exact `mirror.json` it
was saved with, so records that a released runner carried through a rollback are
ignored, and `mirror.json` itself is unchanged.

The change still goes ahead when nothing new was saved: the pinned CLI sends
nothing for unchanged text, so it creates no revision (the Obsidian apps are not
verified). It also goes ahead after a rename, such as the one that lifts an
upload pause, and different text is merged as usual. Pending changes without a
record, such as those of an earlier release, take the copy its last run saw, so a
later save is kept, but a save that run had already pulled cannot be told apart
and the change is retried. Names the server holds twice never count as a new
save. If a run cannot save its state, a change it decided for the first time has
no record until a later run decides it again, and a save in between is not
recognised.

Two gaps remain. A note deleted in Obsidian after a create or update of it was
not confirmed is created again from Git. And the CLI's own session, below, is a
window the runner cannot close.

Right before the upload connects, the runner reads what the server holds now
through a throwaway copy of the CLI state. If a planned note changed since the
plan, in revision, spelling or content, or a name an upload would change has
arrived, it sends nothing: `needs-attention` / `conflict` or `upload-paused`,
listing the notes. The next run pulls those changes and plans again, where a save
of the old text wins as above. Changes to other notes do not stop the upload.

Once connected, the CLI compares a late change by content, not revision, sends no
expected revision and has no hook before it writes. Even after it has received a
save, it sends its own copy of the note 10 to 30 seconds later, by size; only
stopping it in that interval would prevent that, and the runner does not rely on
it. The CLI can still overwrite:

- a Markdown note re-saved with its old text, emptied, or saved while it is being
  sent;
- any late change to a `.canvas` or `.base` file, which it never merges;
- a late deletion, which Jarvis's update undoes, and a note saved while its
  delete is being sent;
- a new spelling, which it can rename or use to replace a twin's text.

The runner reads the CLI's log afterwards, also when the upload fails or times
out. It lists each planned note another device saved under the upload, on every
run as `needs-attention` / `conflict` (a failed run keeps its own reason), until
Obsidian saves that note again.

A failed or timed-out upload leaves the other save in the CLI's state, unless
the CLI heard its own write back. The next run reads it before pulling and puts
it back, to Git and Obsidian, as an ordinary planned change, so guards, limits,
screening and the name pause apply. Text Obsidian held before replaces Jarvis's
write; other text is merged with Git, and Obsidian wins what cannot be merged.
Jarvis's replaced text stays in Git history, and that run lists the note. A
put-back that the per-run cap puts off is committed to Git at once and written
to Obsidian by a later run.

A deletion is never repeated over Jarvis's write, and a deletion both sides made
lists nothing. The server, not the CLI, says which device a deletion came from,
and the CLI records what it is told. So while Jarvis's delete is unconfirmed, a
deletion under another device may be Jarvis's own or a later one in Obsidian. A
save made before such a deletion is never put back, even if the deletion arrives
later: the note stays listed until Obsidian saves it again, also when it really
was saved and then deleted there. The entry holds the CLI's record of the save,
not its text. The text can be downloaded only while Obsidian's server still
serves that revision (not verified live), and it is in Git only if Git already
held it.

The CLI takes any deletion of a note that arrives while Jarvis's delete of it is
open for its own echo, and drops its record of an earlier save. A save and then
a deletion at that point are listed only if the CLI's log reported the save, with
nothing to download; without that line, nothing records them.

Otherwise the note is only listed: after a confirmed upload the CLI no longer
holds the save. Nothing at all is recorded when the connection drops before the
CLI has processed the save, or when the failed run cannot save its state. A save
with new text that was overwritten is in neither Git nor the runner's state;
Obsidian's version history may hold it (not verified). The live service's message
order and its download of a replaced revision are not verified.

Retries and upload checks find a file by its NFC identity and keep its on-disk
spelling. Skipped notes, such as two spellings of one note or of a folder it
needs, stay pending. Fresh state suppresses all Obsidian writes even when
configured `on`.

The optional vault password is passed to `ob sync-setup` through its argument
array because the pinned CLI exposes no password environment-variable or stdin
input. The container is single-purpose and runs as non-root.

HTTP 401/403, missing or blank required Key Vault secrets, and the CLI's
explicit invalid/expired-token output are classified as `auth`. Transient Key
Vault or GitHub errors, timeouts and network failures remain failed outcomes
for the next scheduled retry. Windows-invalid names are counted skips. Upload
verification checks only the paths applied by that run, so an unrelated remote
edit downloaded by bidirectional sync does not create a false upload failure;
changes the upload made without a plan are found in the CLI's log.

The container can be smoke-tested locally with:

```sh
docker run --rm --entrypoint ob jarvis-vault-mirror:local --version
docker run --rm \
  --mount "type=bind,source=$PWD/apps/vault-mirror/test/container-smoke.mjs,target=/tmp/container-smoke.mjs,readonly" \
  --entrypoint node jarvis-vault-mirror:local /tmp/container-smoke.mjs
```

These tests use synthetic values and in-memory services; they do not contact
Azure, GitHub or Obsidian. The pinned CLI's config filters and timeout recovery
were checked against the `0.0.14` package source; no test here runs the CLI
wrapper. The production job runs the pull command on every run and the upload
command whenever it writes back.

## Inputs and policy

`src/engine/index.ts` exports `planReconcile(input): Plan` and `validatePolicy`.
Types and action ordering are documented in `src/engine/types.ts`.
The validator accepts unknown input or JSON and returns a validated policy or
only fixed `policy-missing` / `invalid-policy` / `invalid-pattern` codes. Never log
the policy, a Zod diagnostic or a regular expression. All keys are required;
unknown keys, missing/empty documents, invalid field types and invalid patterns
fail closed. An empty allowlist grants nothing. Extension values include the dot
(for example, `.md`). Policy values used in tests are synthetic, not owner policy.

The engine receives in-memory O (Obsidian), G (GitHub), and B (last common base)
maps, policy, limits, write-back mode, initialization flag, Unix milliseconds,
content readers and a three-way merge function. Content readers and merge must
be pure, synchronous functions over supplied data. They must not do I/O.
The merge implementation must preserve independent changes and be idempotent
when retried against a partially applied merge. A throwing reader/merge is
sanitized to a skipped path, not exposed as an error message.

Inventory paths are vault-relative, slash-separated and normalized to Unicode
NFC. The engine also normalizes incoming keys, retaining original reader keys.
NFC/NFD spellings on different sides represent the same path, and a Git update
or delete names the existing tree entry in its own spelling. A new note goes into
the written side's existing folders using their spelling at every level,
including empty working-copy folders; if a folder on the way has two spellings on
that side, the note is skipped as a path collision. Duplicate
normalized keys within one map, or different live NFC spellings that collide under
conservative Unicode caseless comparison, are skipped, never coalesced.
File/descendant collisions across live inventories also skip affected approved paths,
including descendants blocked by an excluded ancestor file. The runner passes
every non-folder Git tree path (also excluded files and submodules) for this check
without reading excluded content.
Stale base-only spellings and file paths do not register live collisions; once
absent from both live sides, those base entries can be forgotten.
Content hashes are SHA-256 over UTF-8 after CRLF → LF; other text, including a
leading byte order mark, is preserved. Secret patterns are tested without that mark.
Inventory sizes describe original bytes. Read bytes and hashes are checked before
planning outgoing content; output text uses LF with a matching hash and size.
All inventory records must be regular non-executable git mode `100644`.

Approval applies the private policy: no dot-prefixed, or `_agent-activity` segment,
no excluded prefix, an allowed first directory (root files skip this check),
an allowed extension, and no excluded filename or filename-pattern match.
Comparisons ignore case; regexes compile with only `i`. Unsafe relative paths
are rejected before policy evaluation. Non-approved paths never enter actions
or skipped-path lists.

## Decisions and recovery

Equal sides record B if it is stale or missing; an already-current base needs no
action. Both absent forget B. A one-sided creation propagates to the other side.
A one-sided deletion propagates only when the survivor equals B; if the survivor
was edited, the edit wins and recreates the missing side. With two different
present files, a missing base is a conflict; one unchanged side accepts the
changed side; two changed sides use the injected three-way merge. A clean merge
writes the merged content to each side that does not already have it. An unclean merge, including a
two-sided change with no common base, resolves in Obsidian's favour and writes
that content to GitHub. A conflicting note therefore never waits for an owner.

The runner's line merge combines only edits separated by at least one unchanged
base line. Edits that overlap, touch or insert at the same place conflict,
identical edits count once, and a retry against a partially applied merge
returns the same text or a conflict, never a second copy of an edit. A merge is
reported clean only when retrying either side against its result reproduces it,
because repeated lines can be aligned differently when the merged text is diffed
again; otherwise it conflicts.

The resolved note advances the common base only after the required side write
succeeds. Any older `conflictFirstSeenAt` metadata is cleared when the fresh
snapshot is planned; the GitHub version remains in history. This preserves the
existing Obsidian-precedence decision while removing the former 24-hour manual
attention window.

The runner applies GitHub actions as one atomic commit and only then applies
planned Obsidian writes. It records a common base only after the required side
writes succeed. A failed run never advances or forgets a base, and a later run
settles only what the server holds. GitHub's
non-force ref update rejects a moved branch; the runner reads and replans once,
and a second rejection ends the run as `push-rejected`. The commit message is
the fixed text `Update vault mirror`, and the request sets no author or
committer, so GitHub uses the App installation's identity. After a crash, the
next run reads fresh snapshots and replans rather than
resuming a stale plan. `test/policy.test.ts` covers approval and planner rules;
`test/runner.test.ts` covers note identity, retries, limits and run history.

## Write-back and guards

Write-back defaults to `dry-run`; production has been `on` since 22 October
2026. Every `...OnO` action is suppressed and counted as `pendingWriteBack` in
`dry-run`, on freshly initialized/lost base, or after a hard guard trip. Do not
record/forget that path's base while write-back is pending. O → G writes are
not mode-gated.

Two acceptance-property wordings conflict with the explicit decision table:
“no write action in dry-run” means **no Obsidian write**, not no GitHub upload;
“no path in both directions” excludes the required **clean merge**, which can
write the same content to both. The code follows these explicit semantics.

`maxChanged` counts all proposed file mutations per direction, including deletes;
`maxDeletes` counts deletes per direction. Runner configuration defaults them to
25 / 3 and enforces hard maxima 100 / 10. Limits supplied here must be
nonnegative integers within those maxima. Ordinary work is selected as whole
paths up to each cap and the rest is deferred to the next ten-minute run; this
prevents a normal backlog from becoming a permanent `guard-tripped` result.
Pending retries are part of the same plan and every limit and guard, counted once
per note and selected first. Retries over a positive limit are ordinary deferred
work: they keep their base and pending entry. A due retried delete while
`maxDeletes` is 0 trips `max-deletes-O` exactly like a new one, and nothing is
applied on either side. In `dry-run` pending notes count toward the guards but
get no action.
Deleting more than 10% of distinct base paths across both directions, an empty
side versus at least ten approved files, or more than 20% of base paths missing
on either side still empties **all** actions, including base updates. Threshold
equality is allowed. Proposed mutations are counted before write-back gating,
and the missing-base and ratio checks use the inventories as the run found them,
so held and new deletes add up. A held run stays held until the sources satisfy
the guard again; nothing bypasses it.
The runner status and production log carry any hard guard reason(s), proposed
per-direction counts and deferred counts, so an operator can see batching
separately from real safety protection without exposing a note path.

Caps no longer need a manual one-run increase for ordinary bounded work. This
cannot override empty-side, missing-base or ratio guards: restore/verify complete
snapshots rather than bypassing partial-pull protection. No automatic bypass is
provided for hard guards or per-path secret failures.

Oversized, invalid, non-regular, colliding, unreadable or mismatched paths skip
individually. Outgoing credential-pattern matches skip only that path and flag
`needs-attention` / `secret-match`; the match is never returned. Merged text is
checked too. A guard verdict takes precedence over per-path attention reasons.

## Status and privacy

`@jarvis/contracts` exports the strict `vaultMirrorStatusSchema` and
`VaultMirrorStatus`. Counts are nonnegative integers. `lastSuccessAt` is required
and nullable before any success. Timestamps are offset-aware ISO strings
(64 characters maximum), run IDs are 1–128 characters, and the required
`conflictPaths` array contains at most ten paths of 1–1024 characters.
Only the contract's fixed outcomes/reasons are accepted; unknown keys fail.

Actions contain note text and skipped entries contain private paths. **Never log
or publish a plan.** Only counters, fixed reasons and verdict are log-safe.
Status contains no note text or credential, and permits paths only in
`conflictPaths`; those belong solely in private status storage and the
authenticated Status page. The runner must construct status explicitly, not
spread a plan into it. Tests use synthetic fixtures only.

## Obsidian CLI assumptions

The tools lock pins `obsidian-headless` 0.0.14, whose binary is `ob`. The wrapper
invokes it with an argument array and gives the child only `PATH`, `HOME`,
`XDG_CONFIG_HOME` (below the run's configuration home) and
`OBSIDIAN_AUTH_TOKEN`. It uses three commands: `sync-setup` (the vault name and
device name `jarvis-vault-mirror`), `sync-config --mode pull-only|bidirectional`
(policy excluded folders, synced vault settings cleared) and `sync`, each bound
to the working copy with `--path`. The CLI keeps one `config.json` per vault
below `$XDG_CONFIG_HOME/obsidian-headless/sync/<vault id>/`; the runner edits
only the one whose `vaultPath` is the working copy and fails the run unless
exactly one matches. `ob sync` has no machine-readable output, so its exit code
and the server record decide delivery; its log is read only for the changes it
received and made. In the pinned CLI, a `bidirectional` `ob sync` compares the
whole working copy with its own
record of server files (`state.db`, archived with the runner state): it uploads
every differing file and deletes every server file and folder missing locally.
`pull-only` applies new server changes and leaves local-only differences in
place. To download a note the server holds differently, the runner queues the
server's own record in `pending_files` of a copy of `state.db` and runs
`pull-only` there. Both use the pinned version's schema; the run fails
`pull-failed` if they cannot be used.

The pinned CLI keeps each path under a composed (NFC) name with plain spaces. An
upload therefore renames a server name that holds decomposed letters or a
non-breaking space (U+00A0, U+202F), even for a single note or folder, and
deletes anything below a hidden (dot) folder, which its local scan skips,
whatever `VAULT_MIRROR_MAX_DELETES` says. Its only exclusion matches folders.
So while such a name is in a synced folder, or a waiting write would create one,
nothing is uploaded: the run plans Obsidian writes as `dry-run` does. Pulls and
GitHub changes continue, waiting writes and deletes stay waiting, guards and
limits are unchanged, and the status is `needs-attention` / `upload-paused` with
those names first in `conflictPaths`. A note whose earlier upload is waiting to
be retried is held in both directions, so Git can lag behind it: an Obsidian
edit to it reaches Git only once uploads resume. Nothing is reported when nothing
is waiting for Obsidian. Deleting such a note, when no other name is affected, is
an ordinary delete and is sent. Uploads resume on the first run after the name is
renamed or removed in Obsidian. A listed name can look normal; give it a new
name, since a phone may treat retyping the same one as no change.

The CLI's pull also mishandles these names: it can merge two server files it keys
alike, and misses renames and deletions of ones it spells differently. For names
a pull changed, the runner rebuilds its copy from the server record, one file per
name in each download. If that fails, the run fails `pull-failed` without saving
state, so the next run pulls the changes again. Names the server holds twice, by
the CLI's comparison, are path collisions, written to neither Git nor Obsidian.

A name that reaches the server after the run's pull stops the upload at the
check before it connects. One that arrives during the CLI's session is reported
but not prevented: the upload can re-spell it, or replace a composed note's text
with that of its decomposed twin. Git then keeps the older text and lists the
note until it is saved again in Obsidian, after which the older text is only in
Git history. A file and a folder whose names differ only in form stop the pull
itself (`pull-failed`). Case-only pairs on the production file system are
untested. To count the names that would pause uploads, run
`node apps/vault-mirror/dist/preflight.js <local vault folder> [excluded folder...]`:
it lists folders, opens no file, writes nothing and prints counts only; hidden
entries are not counted. The production job has run
these interactions against the live service since 20 October 2026 (environment
authentication, setup, pull-only mode) and, since 22 October 2026, the upload
with the bidirectional mode switch.
Delivery of an upload to a second device and the timeout recovery path are not
separately verified. The wrapper captures bounded output for internal
classification but never logs it; `ob sync` output may contain local paths.
The pinned README says a password is needed only for end-to-end encrypted vaults,
but the inspected CLI source appears to reject `sync-setup --json` without one
unless the service response supplies it. First setup without the optional
password secret may fail; this is unverified.

ESLint denies ambient I/O, time and randomness globals in `src/engine`. Keep
engine imports to engine-local modules, Zod and the SHA-256 `createHash`
primitive; no test enforces this. Do not add runtime orchestration to
`src/engine`.
