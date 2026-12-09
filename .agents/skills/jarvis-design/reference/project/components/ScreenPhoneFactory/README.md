# iPhone: Software Factory

The Factory on iPhone, reached from More. The phone shows Foundry tasks only: nothing about agents running on the PC. Every task has an issue and, once the agent has pushed, a pull request, so numbers and links to both are always there. The tabs are in the floating bar over the navigation, where the thumb reaches; the list scrolls behind it. The header keeps the title and how fresh the data is. The four tabs fit without scrolling; the folder button at the end of the bar picks the project.

- **Floor:** four figures (on the line, needs you, merged today, cost today), then the agent chips (All, codex, copilot). Needs you is on top, then the running tasks, furthest along first. A row has the issue number, the title, the agent, the pull request and what is happening now. The line of stages and the status are not on the rows: they show when a task is opened (Dan, 2026-12-09: "Show it only when a task is opened"), so the Floor needs nothing more than the task list gives today. The round button makes a new task.
- **A running task, opened in place:** the line with step names, agent, running time, tokens and cost, the branch, what it is doing now, the last events with "All", a field to steer it, Pause, Stop and the issue on GitHub. More holds the rest of today's task page: the request, Resume, Recover, Continue, details (model, reasoning, created, started, attempts), usage rows, disk, files it made, and the Live Activity switch.
- **A task that needs you, opened in place:** the pull request and its base branch, checks, open review threads, the changed files with "All changes", then Merge, Reviews and Open PR. A failed check shows "Log" and "Run again" on its row, as today.

## What the phone gets today (checked in the code, 2026-12-09)

- **Task list** `GET /factory/tasks` (`FactoryTaskRecord`, FactoryModels.swift): issueNumber, title, request, agent (codex or copilot), state, activity (the "doing now" line), attemptCount, branch, pullRequest (number, url, state), checks (pending, passed, failed), usageSummary (inputTokens, outputTokens, costDkk), startedAt, finishedAt, modelOverride, reasoningOverride.
- **Task detail** `GET /factory/tasks/:id`: the same plus events (type, summary, source runner, backend, github or dan, time) and usage rows (source, metric, quantity, cost). The timeline is these events; a steer is an event from "dan". `GET /factory/tasks/:id/events` streams them live.
- **Delivery status** `GET /factory/tasks/:id/status` (`FactoryDeliverySummary`): flowStages (the line: Queued, Coding, PR open, then Checks, Review and Merge queue only when the repository uses them, Merged), headline, explanation, baseBranch, rulesVerified, pullRequest with headSha and checkRuns (name, state, conclusion, run id), deployment status, canMerge, canRerun.
- **Pull request** `GET /factory/tasks/:id/pull-request?view=diff|reviews|log`: changed files with path, status, additions and deletions; review threads with resolved state; the log of a failed run. Today's app shows these as plain text; the fields are there to draw them.
- **Actions:** steer, pause, resume, cancel, recover (`/controls`), retry, merge and rerun with the head it was shown (`/pull-request-actions`), new task (project, title, request, agent, model, reasoning).
- **Board** `GET /factory/board`: six columns; a card has the issue (number, title, labels, blockedBy, worker), the pull request (number, draft, checks) and the task (state, agent, activity, startedAt).
- **Releases** `GET /factory/projects/:id/releases`: releases (version, sha, status, times), pull requests, workflow runs, deployments and commits.

Drawn from it: everything on these phones. The four figures are counted from the task list; "Running 14 min" is from startedAt; "8 s ago" is the time of the last event; tokens are input plus output.

## Needs backend work

- **The line, the headline and "Ready to merge" on every row of the Floor.** flowStages, headline and canMerge come from the status call, which is one request per task and asks GitHub each time. The list has only state, checks and the pull request. Either the list carries these three fields, or the Floor draws a shorter line (Queued, Coding, PR open, Merged) from what the list has.
- **The name of the failed check on a row** ("unit-backend failed") is in checkRuns of the same status call.
- **"Cost today".** The list has cost per task, not per day; the figure here is the sum for tasks that ran today.

Removed: the "This PC" chip, rows for Claude, Codex, the Copilot app and T3 on the PC, the Agents figure, queue position, "waiting 18 min" and when the checks finished (none of them are in the data).

Guesses, not from Dan: Needs you above the running tasks; the short step names "Queue" and "PR open"; calling Cancel "Stop"; the project as the bar's button and the agent as chips; what sits behind More; a step the repository does not use is left out of the line but keeps its place, so lines compare down the list.

All content is made up.
