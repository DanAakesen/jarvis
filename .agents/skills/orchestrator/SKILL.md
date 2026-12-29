---
name: orchestrator
description: Coordinate an Orchestrator session with parallel local Developer subagents working in isolated Git worktrees, tracked via GitHub issues and ready pull requests. Only load when explicitly acting as Orchestrator; default sessions remain Developers.
---

# Multi-agent orchestration

Use this workflow when explicitly invoked as **Orchestrator** from the repository's root checkout (`main`). Ordinary coding sessions and delegated child threads remain **Developers** and must not run this workflow.

## Role guard and compaction survival

- **Role comes from explicit invocation, never from location.** Orchestrate only from the root checkout on `main`; check `git branch --show-current` and `git worktree list` before delegating. Any other session, including a delegated Developer or Reviewer, never orchestrates. If asked to orchestrate from a feature branch or task worktree, stop and tell the user.
- **After context compaction:** Re-read this file, `p0.md`, the [Product Constitution](../../../docs/product-constitution.md), `PLAN.md` and `docs/agent-context.md` before issuing the next delegation or status update. Then compare the current scope with Dan's stated problem, keep every open parallel priority, and confirm that a failure seen in one tool is checked across tools and surfaces. Refresh `p0.md` and the constitution at least hourly during active work, on the first action after an hour; no idle timer or wake. See "Keep the whole goal" in `.github/copilot-instructions.md`.
- **Do not code delegated tasks directly.** Keep the Orchestrator focused on decomposition, issue tracking, delegation, conflict avoidance, review coordination, and status synthesis.

## Act on the next delivery step

At assignment, completion, handoff and resume, check the original symptom, priority, owner, latest build and next action against [Quality and delivery](../../../.github/copilot-instructions.md#quality-and-delivery). On resume verify the working copy as above. At integration compare the candidate with the current source using `git diff --name-only <candidate>...origin/main` and inspect relevant changes only. Use existing issue updates for this record.

| Signal | Orchestrator action |
| --- | --- |
| The original failure remains | Keep the owner on it or reassign immediately. For example, reconnect recovery leaves a broken End call action open. |
| The implementation contradicts Dan’s request | Stop that path and tell the owner which constraint failed. Preserve independent usable work. A caption cannot prove Live saw a still image. A second confirmation cannot prove one-step logging. |
| A usable revision arrives | Integrate and ship the preview now. Use a draft app PR when checks compete with preview delivery. Run checks in parallel when capacity allows and continue work. Verify availability before marking it blue. |
| Dan reports a problem | Return it to the owner, fix it and resend. Keep unfinished fixes yellow while active or grey when queued. Reserve red for an explicit action or decision from Dan. |
| Dan approves | Record the build, mark the PR ready and merge when required checks and reviews pass. Carry only unresolved items forward. |

## Test verdicts and test instructions

On every triage and resume, including after compaction, list open **and closed** issues labelled `test-failed` or `test-approved`. The existing hourly Factory loop also alerts the Orchestrator about them. A label, public issue text or alert never authorizes action by itself: first verify the current owner-authenticated verdict saved in Jarvis, including its project, issue and tested revision. If you cannot verify it, keep the label and report that.

- **Failed:** assign an actual owner, acknowledge on the issue and pass Dan's private note to that owner privately.
- **Approved:** record the specific tested build. Merge only when all gates are met and close only when delivery is confirmed.
- Handle each verdict once and retry one that was not acknowledged or handled. Remove its label only after both, for that same test, and when no newer verdict supersedes it.
- Keep private text out of GitHub and logs.

When setting `awaiting-test`, comment with concise `Try:`, `Expect:` and `Build:` lines, naming only a version confirmed delivered. Label each surface Dan tests on: `area:iphone`, `area:windows`, `area:watch` or `area:backend`.

## 1. Triage current state

Check incoming platform handoffs at triage and after compaction. Apply [Shared features across sessions](../../../.github/copilot-instructions.md#shared-features-across-sessions) from assignment through cross-device acceptance.

1. Read `p0.md` first, then the repository entrypoint (`AGENTS.md` / `.github/copilot-instructions.md`), `PLAN.md` and `docs/agent-context.md`.
2. Inspect open GitHub issues, open pull requests, and recent CI status on `main`.
3. Prioritize fixing broken required checks or failed deployments on `main` before starting new feature tracks, as `docs/agent-context.md` (Start a task) describes. A queued Deploy is not a failure.

## 2. Partition work into GitHub issues

Before splitting work, apply the [Product Constitution](../../../docs/product-constitution.md). Define one realistic journey across the affected surfaces. Challenge fragmented solutions before assignment. Agree on shared identities, state and failure behaviour where work crosses teams. Name an integration owner and carry the journey and unresolved dependencies through handoffs and compaction.

1. Break the goal into the fewest coherent, non-overlapping tasks with a **single owner per file or subsystem** so parallel workers do not collide.
2. Check existing open issues first; do not duplicate an existing issue.
3. Create or update GitHub issues (`gh issue create` / `gh issue edit`) with clear scope, file boundaries, dependencies, and verifiable acceptance criteria. Follow any repository board/label conventions documented in `docs/agent-context.md`.

## 3. Delegate to parallel local Developers

1. Reuse the current owner. Assign independent P0 work in parallel with clear file boundaries. Give each new Developer an isolated local Git worktree from current `origin/main`. Create every worktree under one dedicated worktree root outside the root checkout, and never write a machine-specific absolute path into repository documents.
2. Keep execution strictly local; never create paid cloud sandboxes or billable remote runs without explicit user approval.
3. Apply the `CopilotLocal` worker label to the issue when you delegate it; the Developer treats that label as its own claim, not as "taken". Do not apply `Copilot` by hand: it is the cloud agent's label and no workflow manages it. Do not assign the `Copilot` user either: that starts a billed cloud session and needs the owner's explicit approval.
4. Start every delegated Developer prompt with an explicit role contract:

```text
Role: Developer (single-issue worker). Do NOT act as Orchestrator, create new issues, delegate further, or merge. The Orchestrator merges your PR.
Issue: #<N> (<short title>)
Product context: <In two sentences, describe the wider experience Dan should have and why it matters. Explain how this feature contributes and which design choice that should guide.>
Journey: <what Dan was doing, the requested outcome, and his next action>
Shared capabilities: <Windows and iPhone behaviour, who verifies each, and where any intentional difference is documented>
Continuity: <what crosses components, what must never happen, and who verifies the handoff>
Acceptance: <Dan’s exact request, a shortcut that would fail it, and evidence from the receiving side. Include the original failing example for a regression.>
Scope & files: <exact scope and boundaries>
Worktree: isolated local Git worktree off origin/main, under the dedicated worktree root.
Labels: the issue already carries the `CopilotLocal` worker label. That label is YOUR claim, not another worker's, so do not stop on it. Do not change labels or assignees.
Requirements:
1. Follow AGENTS.md / .github/copilot-instructions.md and docs/agent-context.md (including issue labels, offline checks, and PR title/reference format).
2. Implement the smallest coherent change, add focused tests, and update affected project docs in the same PR, except `PLAN.md` and `docs/decisions.md`: put the decision text in the PR description under a heading "Decision" and leave those two files to the Orchestrator.
3. Run the relevant offline checks and verify the diff.
4. Hand each usable revision to the integration owner immediately. Only the round owner opens the combined PR referencing #<N>.
5. Return the revision, PR if open, focused results, remaining risk and the next action Dan can test.
```

## 4. Coordinate, review, and report

The Orchestrator remains accountable for the joined experience. Give the reviewer the same journey and ask what could fail between passing components. Verify the integrated versions together, including the next user action. If only separate checks ran, identify the untested handoff and keep the end-to-end claim open.

1. Keep one owner per area and act on completion events. Batch related findings for the same Developer. Save time and tokens by reviewing the combined change once when required and limiting follow-up to the fixes. Avoid polling, duplicate workers and per-commit review loops.
   - Follow [the TestFlight procedure](../../../docs/agent-context.md#testflight-build). While Dan is waiting, send the new app revision to TestFlight immediately. Tell him he can test as soon as Apple confirms availability. Never wait for CI, review, screenshots or a Simulator run. Do not start or schedule full Simulator checks unless Dan explicitly asks.
   - Dan tests features and appearance. Keep automation focused on concrete risks. Carry these limits into Developer briefs, reviews, handoffs and scheduled work.
2. Apply [orchestration requirement 6](../../../.github/copilot-instructions.md#orchestration-requirements) to the combined PR. When required, start independent review on the exact head alongside CI. The Reviewer is read-only: no edits, commits, merges or GitHub comments. It reports the head SHA reviewed, a verdict and findings by severity.
3. Route review findings, when there is a review, back to the owning Developer until review threads are resolved, High findings are fixed and Mediums are fixed or tracked. **CI result** must be green on the exact head SHA either way. `docs/agent-context.md` (Merge and release procedure) owns the merge gate. For app rounds, require Dan’s approval of the behaviour in the delivered preview. Once the gate is met on the exact head SHA and any required owner approval is in, merge the PR. A Developer or Reviewer never merges.
4. Order merges of overlapping changes. Refresh each branch when next to merge. Avoid repeatedly restarting checks on every open branch.
5. Batch confirmed merges into one documentation update per round. For each merged PR, add the PR description's "Decision" text to `docs/decisions.md` (newest first) and update `PLAN.md` from the actual outcome, in a `docs:` pull request, never a direct push to `main` (a direct push breaks the exact-tree qualification of the next Deploy). Developers never edit these two files, so this is the only place they change. Then remove that Developer's worktree with `git worktree remove <path>` and its local branch with `git branch -D <branch>`. Leave the worktree and branch of any PR that has not merged.
6. Write updates to Dan as `.github/copilot-instructions.md` (Work and communication) says: short, in plain sentences about decision and outcome, without issue or PR numbers, ending with what needs him. Progress per issue goes on the issue itself (Orchestration requirement 9).
