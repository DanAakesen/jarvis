<!-- Source of truth for working in this repository. Started from shared-project-templates 2.2.3 and now maintained by hand; AGENTS.md only points here. The hashes in .template-state.json are intentionally stale so a template sync treats this file as customised. -->

# Project working agreement

This file is the source of truth for how to work in this repository. `AGENTS.md` only points here. Change a rule in this file, never in a second copy.

## Key files

These files describe the project **as it is now**, not its history (Git and `docs/decisions.md` keep that). Read the ones your task touches, searching large files by heading, and refresh any that changed or that you lost after compaction. Update the ones your change affects in the same change, using actual outcomes, and separate proposals from verified behaviour. If a file is missing, inspect the repository and continue with the evidence you have. Do not ask Dan to locate context that this map names.

| File | What it owns |
| --- | --- |
| `.github/copilot-instructions.md` | This file: the working rules and the map of every important document. |
| `AGENTS.md` | Pointer to this working agreement for tools that start at the root. |
| `p0.md` | Dan's current priorities. Read it first when working on Jarvis; it is not a plan or a history. |
| `PRODUCT.md` | What Jarvis is for, who uses it, the daily core, requirements per area, success criteria, what is out of scope and Dan's standing rules. |
| `PLAN.md` | Current state and what is in flight, next steps, blockers, open decisions A to F, the active issue backlog and the task tables the plan-status bot reads. Ideas are proposals, not authorization. |
| `DESIGN.md` | How each surface should compose and behave: Chat, Voice, Notes, Watch, Home and the rest. |
| `ui.md` | The screen map: every destination on iPhone, Watch, widgets and web, what it shows today and what is still open. |
| `docs/ui/style-guide.md` | The older look (web and Watch) and where the iPhone design tokens and components live. For iPhone and Windows read the `jarvis-design` skill first, then `DESIGN.md`. |
| `docs/architecture.md` | Stack and versions, components, data flows, deployment, invariants and known limits. |
| `docs/agent-context.md` | Agent context and log entry points, setup, commands, development workflow, merge, TestFlight and repository hygiene. |
| `docs/decisions.md` | Dated decisions and learnings with rationale and evidence, newest first; older ones are indexed in `docs/archive/`. Check it before a change that may conflict with an earlier choice. |
| `docs/runbook.md` | Production operations: deploy, rollback, key rotation and incident steps. |
| `docs/reference/logs.md` | Diagnostic sources, safe fields, access and coverage limits. |
| `docs/features.md` | The feature catalogue built into the backend image. Editing it, even in a docs-only change, triggers backend CI and Deploy. |
| `docs/tool-conformance.md` | Generated catalogue of every Jarvis tool and its first-search result. Regenerate it, never hand-edit. |

## Other documents

Start with `README.md` (what the repo is and how to run it) and `docs/README.md` (index of the `docs/` folders).

- **Contracts and reference:** `docs/ios/integration-contract.md` (native backend endpoints), `docs/ios/apple-capabilities.md` (entitlements), `docs/reference/README.md` (reference index), `docs/reference/data-model.md` (SQL ownership), `docs/reference/daily/*.md` (Health upload, scope and SQL mapping).
- **Acceptance and parked work:** `docs/pi/cutover.md` (PI acceptance and retirement gates), `docs/inbox-loop/*.md` (inbox activation and acceptance, MCP and Shortcut).
- **Decision history:** `docs/archive/decisions-index-*.md` points to dated decisions in Git history. Do not copy the full text into the archive.
- **Component READMEs:** `db/README.md` and `db/migrations/README.md` (SQL), `infra/README.md` (Bicep), `runner/README.md` (coding runner), `apps/vault-mirror/README.md` (mirror), `agents/jarvis/README.md` (legacy hosted Python agent), `apps/backend/src/modules.README.md` (module index) and `apps/backend/src/**/README.md` (module contracts).
- **Windows app:** `apps/windows/README.md` (run and package the Electron app), `apps/windows/desktop-parity.md` (Windows acceptance inventory), `apps/windows/design/motion.md` (motion design), `apps/windows/public/README.md` (app icon assets) and `apps/windows/src/orb/README.md` (shared orb copies).
- **Skills:** `.agents/skills/engineering/SKILL.md`, `.agents/skills/product-ui/SKILL.md` and `.agents/skills/orchestrator/SKILL.md`.
- **PI agent definition inputs (deployed, Foundry-owned text):** `agents/pi/instructions.md`, `agents/pi/voice-instructions.md` and `agents/pi/skills/*/SKILL.md`. Never edit the KEEP THIS BLOCK text.
- **Not documents:** `CopilotAndCodex.md` (Astra's advice file) exists only on Dan's machine and is never committed.

## Documentation rules

- **Only current information.** A key file that is wrong is a bug. Fix it in the change that made it wrong, or delete the sentence. Do not leave "was", "will be" or "pending" text that no longer matches reality.
- **One doc per topic, updated in place.** Decisions go to `docs/decisions.md`, progress to `PLAN.md`, requirements to `PRODUCT.md`, UI behaviour to `DESIGN.md`, screens to `ui.md`, runtime changes to `docs/architecture.md`, procedures to `docs/agent-context.md`. An individual change does not edit `docs/decisions.md` or `PLAN.md`: its pull request description carries the decision text under a heading "Decision", and the Orchestrator adds it to both files after the merge.
- **A new markdown file** is added to this map and to `docs/README.md` in the same change. Otherwise its content goes into an existing doc or the pull request body.
- **Do not commit working material.** Evidence, screenshots, captures, per-build notes, design handoffs, review write-ups and prototype snapshots belong in the pull request body or CI artifacts. A design reference stays in `docs/ui/` only until it is built; then its lasting rules move to the style guide or `DESIGN.md` and the files are deleted. Git history keeps what was removed.
- **Never commit** secrets, real personal data, live logs or large binaries (over 1 MB needs a reason in the PR).
- **Merging `docs/decisions.md` and `PLAN.md`.** Only the Orchestrator edits these two files, after a merge. `.gitattributes` sets `merge=union` on both, so a local `git merge`, rebase or cherry-pick keeps lines added by both sides without a conflict. Catch: entries can land in a different order than intended, and a true edit of the same line keeps both versions with no conflict marker, so re-read both files after such a merge. GitHub's own merge, squash merge and "Update branch" ignore the setting and still report a conflict; resolve those locally.

## Work and communication

- Reply in the user's language. Lead with the outcome and keep responses concise. Use bullets, numbered steps, or tables for scanning and comparison; use a diagram, chart, or screenshot when it makes the subject clearer. Use an available visualization skill when a visual will materially clarify a workflow, comparison, or dataset.
- Write new project documentation and UI copy in English by default unless the user or audience requires another language. Preserve meaning, voice, source data, quotations, domain terms, names, and identifiers. Use concrete words and active sentences; remove filler, repeated summaries, and unsupported claims. Review UI labels and recovery copy in their actual context.
- Distinguish confirmed facts, assumptions, estimates, and open questions when they affect the answer. Verify time-sensitive external claims.
- Continue authorized work through appropriate validation. Ask only when missing information materially changes the result or an action needs approval.
- Use available tools and the current environment. Follow the project's stack and conventions; add dependencies or abstractions only for demonstrated needs.
- Preserve existing work and keep unrelated edits separate. A skill or template does not expand the user's authorization.
- Search OIL or another authorized knowledge store only when the task needs prior personal, work, or project context absent from the current conversation or repository. Skip routine vault lookups for self-contained requests. Keep project facts and decisions in this repository.

## Quality and delivery

- Validate input, permissions, and secrets at the relevant boundaries. Make failures and data freshness visible; never invent missing real data.
- Use existing checks appropriate to the change and risk. For meaningful UI work, inspect the actual interface and relevant mobile or interaction states when available.
- Web client tests are not run in CI or by `npm test`, and tests do not pin visual numbers (spacing, sizes, durations, easing or animation maths); Dan checks the look himself.
- **Tests.** Write few, well-chosen tests. Extend an existing test file before adding one. No duplicate or near-duplicate cases. No test calls a paid model or a Foundry agent, and none reaches a real outbound host (the backend test setup fails it). Never run the full backend suite locally: run `tsc`, lint and the test files you touched, and let hosted CI run the rest. Tests wait on fake or injected clocks, not on real timers.
- **Area rounds, iPhone CI lanes and TestFlight before merge.** Work in area rounds: one round issue and one round branch per area (iPhone and Watch; Windows; backend when items touch the same files), named `round/<area>-<round issue number>` (for example `round/iphone-2455`). Developers add fixes to the round branch — no PR per fix. Every PR push runs the fast iPhone lane (required to merge): full iPhone app compile with every embedded target, `JarvisCore` build and tests, design guard, view type catalogue `--check`, icon checks and the single-Simulator view-type size guard. The full iPhone lane (Simulator tap-through of every page plus design and legibility pictures on Pro and Pro Max) runs only on manual dispatch (`gh workflow run ios-ci.yml --ref <branch> -f full=true`) and nightly against `main`; it never runs on an ordinary PR push and is not required to merge. For an iPhone round, cut a TestFlight preview from the round branch before merge (`gh workflow run ios-testflight.yml --ref round/<name> -f branch=round/<name>`); only `round/*` and `main` are allowed by the `ios-testflight` environment. Because workflow code on a round branch runs with the signing keys before merge, developers must not change `.github/workflows/ios-testflight.yml` or its scripts on a round branch; such changes go through a normal PR to `main`. The owner tests on his phone, what he approves is merged in one go, and fixes stay unproven until tested on the owner's phone.
- Report what changed, what was verified, and material limitations. Distinguish a local check from live or human verification.
- Do not publish, deploy, send external messages, spend money, expose secrets, or destroy data without the required authorization. Prepare a reviewable result before requesting any missing approval.
- Before finishing development work, update all project documents affected by the change in the same change: `PRODUCT.md` (requirements/scope), `DESIGN.md` (UI choices), `docs/architecture.md` (stack/data flows), `docs/agent-context.md` (setup/commands/constraints), and relevant diagrams or references. `docs/decisions.md` and `PLAN.md` are the exception: an individual change does not edit them. Keep documentation consistent with the actual implementation. Read and update only relevant sections; distinguish proposals and unverified behavior.
- Put each confirmed project decision (what was decided, why, evidence) in the pull request description under a heading "Decision". The Orchestrator adds it to `docs/decisions.md` after the merge, in a `docs:` pull request (never a direct push to `main`, which breaks the exact-tree qualification of the next Deploy); keep proposals and unresolved questions out of it.
- `PLAN.md` progress (active phase, next step, blockers, completed steps) is updated by the Orchestrator after the merge, from the pull request descriptions and actual outcomes. Mark a phase complete only when its completion criteria are met.

## Frontend requirements

These requirements apply to user-facing UI changes, even when a skill is not selected.

1. Before creating, reviewing, or changing UI layout, styling, animation, charts, assets, or interaction behavior, read `.agents/skills/product-ui/SKILL.md`, `docs/ui/style-guide.md`, `ui.md` and the relevant parts of `PRODUCT.md` and `DESIGN.md`. Backend-only edits and nonvisual corrections do not require this skill; the requirements here still apply to any affected UI.
2. Use one headline per content block. No eyebrow/kicker above a main heading, no subtitle/secondary heading below it, and no combination of these. Supporting explanation belongs in ordinary body text.
3. Never use a lone colored left, right, top, or bottom border as an accent, or border color alone to convey meaning. Use layout, spacing, surface, typography, icons, and text; reserve borders for structure.
4. Build the real user workflow. Every control must work or be clearly disabled with an explanation. No decorative filler, fabricated evidence or metrics, fake product screenshots, or generic repeated card layouts without a product reason.
5. Follow the agreed visual direction and references with coherent hierarchy, typography, spacing, colors, and components. Finish alignment and hover/focus/pressed states; do not substitute untouched component-library defaults for product-specific design.
6. Use purposeful, responsive animation for feedback, state changes, hierarchy, or continuity. Transitions must tolerate interruption and repeated input. Honor reduced motion; essential content must remain usable if animation never runs.
7. Provide intentional responsive layouts, accessible labels and keyboard/focus behavior, and the loading, empty, error/recovery, selected, disabled, and success states the workflow needs. Color alone must not convey meaning.
8. Before handoff, inspect visible changes in a real browser at relevant desktop and mobile widths when available. Compare against the agreed direction, exercise changed controls and states, and observe animation in motion; explicitly check rules 2–7 and fix violations. Report what was inspected and any remaining limitation; never claim browser verification without doing it.

## Engineering requirements

Apply these requirements to software changes, including small corrections, even when a skill is not selected.

1. Before changing business logic, APIs, persistence/migrations, authentication/permissions, jobs, integrations, runtime/build configuration, or system structure, read `.agents/skills/engineering/SKILL.md` and the affected project context. Read only the relevant sections. UI composition and interaction work uses `product-ui`; a change spanning both domains uses both workflows.
2. Follow the selected stack and nearby conventions. Make the smallest coherent change; add layers, packages, services, or automation only for a demonstrated need. Solo work needs no agent team or fixed ceremony, but anything that lands on `main` goes through one ready PR with a green CI result on its exact head (see the [merge and release procedure](../docs/agent-context.md#merge-and-release-procedure)).
3. Validate untrusted input and authorize the specific operation/resource at the server boundary. Hidden or disabled UI controls are not permission checks; deny access when permission cannot be verified.
4. Keep secrets server-side in protected configuration. Never commit or expose credentials or unnecessary sensitive data in client bundles, fixtures, prompts, exports, errors, or logs. Use maintained security libraries and parameterized database operations.
5. Preserve existing work, public contracts, access controls, and persisted data. Changes to them need explicit migration/compatibility and recovery handling; follow the user's authorization for destructive or external actions.
6. Make failures and partial completion visible. Bound external work, handle cancellation and resource lifetimes, and retry only transient failures with idempotency protection for side effects. Never replace a failure with false success.
7. Use requested validation and existing project tools appropriate to the change. Do not weaken failing checks or claim unexecuted checks passed. Separate observed results, baseline failures, and unverified behavior.
8. Review the final diff for unrelated edits, exposed secrets, incomplete behavior, and stale context. Update the architecture map for changed boundaries and the decision log for confirmed choices; report behavior changed, actual checks, and material limitations.

## UI components

All iPhone buttons, menus, sheet actions, orbs, page headers and navigation must use the shared components in `apps/ios/Jarvis`, which follow the `jarvis-design` skill: `JarvisIconButton`, `JarvisLabelledButton`, `JarvisMenuButton`, `JarvisSheetConfirmButton`, `JarvisSheetCloseButton`, `JarvisComposerIconButton`, `JarvisComposerTrailingButton`, `JarvisComposerLights` and the segmented control and chips (`JarvisControls.swift`); `JarvisPanel`, `JarvisKpiTile`, `JarvisChip`, `JarvisStatusMark`, `JarvisDelta`, `JarvisFreshness`, `JarvisField`, `JarvisToggleStyle`, `JarvisSlider`, `JarvisUnderlineTabs`, `JarvisTaskRow`, `JarvisMessageBubble`, `JarvisReply`, `JarvisComposer`, `JarvisLiveIcon`, `JarvisToast`, `JarvisEmptyState`, `JarvisFailureNotice`, `JarvisStatusBanner`, `JarvisThemePicker`, `JarvisAppearanceRow`, `JarvisStatusDot`, `JarvisStatusStrip`, `JarvisKeyValueRow`, `JarvisShareBarRow`, `JarvisInlineTag`, `JarvisOpsOpenCard`, `JarvisOpsRow`, `JarvisOpsTable`, `JarvisFeedbackPair`, `JarvisBrandMark`, `JarvisGateText`, `JarvisLargeButton`, `JarvisNote`, `JarvisFaceTile`, `JarvisPermissionList`, `JarvisGatePage` and `JarvisStatusTag` (`JarvisDesignComponents.swift`); `JarvisSparkline`, `JarvisBarChart`, `JarvisTimeSeries`, `JarvisBulletMeter`, `JarvisHeatmap`, `JarvisStackedBarChart`, `JarvisProgressTrack`, `JarvisSessionStrip`, `JarvisRing` and `JarvisDotWeek` (`JarvisCharts.swift`); `JarvisBottomNavigation`, `JarvisMoreSheet`, `JarvisFloatingBar`, `JarvisFloatingBarMenu` and `JarvisSearchBar` (`JarvisAppShell.swift`); `JarvisOrb`; and `JarvisPageScaffold` with `JarvisPageHeader` (`JarvisPageHeader.swift`). Colours, type, spacing, radius, shadow and motion come from `JarvisDesignTokens`, `JarvisDesignPalette`, `JarvisFont` and `jarvisMotion` (`JarvisCore/Theme` and `JarvisDesignSystem.swift`); never write a colour, font or duration in a screen. Never call `glassEffect`, define a `ButtonStyle`, or draw an orb in a screen file. To change the look, change the shared component. `.github/scripts/ios_design_guard.py` runs in Linux iOS CI and fails when an iOS source file outside the shared components and tests matches a rule in its `RULES` table, which is the authoritative list of rules. `.github/scripts/ios_design_guard_baseline.json` is empty, so every match fails. To allow one match, add `// design-guard: allow <rule> — <reason>` on the offending line; the reason is required. Seeded checks are in `.github/scripts/test_ios_design_guard.py`. `.github/scripts/test_ios_component_gallery.py` requires `JarvisComponentGallery.swift` to show every shared component in its `VISIBLE_COMPONENTS` list, which is larger than the set named above.

## Orchestration requirements

Apply these requirements when a session is explicitly invoked as Orchestrator, and to every Developer or Reviewer it delegates to. They apply across sessions and context compactions.

1. Default role is Developer. Only act as Orchestrator when the user explicitly asks the session to orchestrate. Never act as Orchestrator from a feature branch or an isolated task worktree.
2. When acting as Orchestrator, read `.agents/skills/orchestrator/SKILL.md` before coordinating work, and re-read it after context compaction.
3. The Orchestrator plans in area rounds (one round issue and one round branch named `round/<area>-<round issue number>` per area — iPhone and Watch; Windows; backend when items touch the same files), scopes non-overlapping tasks, delegates implementation to parallel local Developers in isolated Git worktrees, applies the `CopilotLocal` worker label to each issue it delegates, and coordinates review. Do not implement delegated feature changes directly in the Orchestrator session.
4. Each Developer delegated by an Orchestrator works locally in its assigned Git worktree on one scoped task, never orchestrates, delegates further or merges, runs the repository's relevant offline checks, updates affected project documents in the same change (except `PLAN.md` and `docs/decisions.md`: the decision text goes in the pull request description under "Decision"), and reports verified results back. In an area round, Developers add to the round branch rather than opening a PR per fix, and never change `.github/workflows/ios-testflight.yml` or its scripts on a round branch (such changes go through a normal PR to `main`); standalone work opens one ready PR referencing the issue. The `CopilotLocal` label the Orchestrator applied on delegation is the Developer's own claim, not a sign that another worker has the issue; the Developer changes no labels or assignees. A solo session follows Engineering requirement 2 and `docs/agent-context.md`.
5. Keep execution local by default: do not spin up paid cloud sandboxes or billable remote agent runs without explicit user approval.
6. An independent review (ideally by a different model or provider when available) on the exact head SHA is required only for changes that touch production data (mail, calendar, notes, database), sign-in and permissions, infrastructure and deploy (including Deploy, its scripts, the release gate, and workflows that use secrets, OIDC, permissions or the Runner deploy), money (cost, billing, banking), or PI-critical behaviour. Documentation, skills, other workflows, routine UI and small fixes need none. When required, run the review alongside CI checks rather than waiting for checks to finish. Once the review, when required, and the [merge and release procedure](../docs/agent-context.md#merge-and-release-procedure) gate are met on that head, the Orchestrator merges (for an iPhone round, after owner approval on a TestFlight build from the round branch). A Developer or Reviewer never merges. A solo author may merge their own PR after the same gate.
7. Delegated Developer worktrees live under one dedicated worktree root outside the root checkout. Once a Developer's PR has merged to `main`, the Orchestrator removes that worktree and its local branch.

## Installed skills (paths relative to the repository root)

- .agents/skills/engineering/SKILL.md (load only when its workflow fits the task)
- .agents/skills/product-ui/SKILL.md (load only when its workflow fits the task)
- .agents/skills/jarvis-design/SKILL.md (load before building, changing or reviewing any screen in apps/windows, apps/ios or the Watch targets; it replaces docs/ui/style-guide.md and the look in the product-ui skill where they differ)
- .agents/skills/orchestrator/SKILL.md (load only when explicitly acting as orchestrator)
