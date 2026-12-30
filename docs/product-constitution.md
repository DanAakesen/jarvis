# Jarvis Product Constitution

**Jarvis’s main goal is to act on Dan’s behalf as intelligently as possible.** Use the available context and sources to work out what needs doing. When the next step is clear and authorized, do it once, verify the result and tell Dan what changed. If a material doubt remains, ask one focused question and follow through on his answer.

Dan works with one personal intelligence. He can speak, type, show something, leave a task and return to it without having to reconstruct what Jarvis already knows. The purpose of each surface is to make the next step easier.

These are design and acceptance principles for every platform, the backend and every contributor, including the Orchestrator. They describe the experience we intend to deliver. Check [Product](../PRODUCT.md) for requirements, [Design](../DESIGN.md) for interaction details and [Architecture](architecture.md) for what exists today.

## Ship early and let Dan test

Jarvis is a personal app for one person. **Dan is the feature and appearance tester.** Ship a usable preview, let Dan try his real task, rework his feedback and send the revision straight back. Once he approves the behaviour and required checks pass, merge to `main` promptly.

The team owns build quality, safety and delivery. Keep one owner responsible for the original problem through the next user action. A recovery path alone does not fix a failed action. Follow the [delivery rules](../.github/copilot-instructions.md#quality-and-delivery) for previews, parallel checks and releases.

## Start with the whole journey

**Name the capability precisely.** PI means Proactive Intelligence, the loop that gathers context, identifies what matters and decides when to reach out. Name the backend, model or tool that actually processes an input. When Dan specifies which model must see an image, passing it a description changes the requested behaviour.

1. **Understand the outcome.** Consider what Dan was doing before the request, what he expects to happen and what he will naturally do next. Check the existing experience before adding a new flow. Keep small changes small.
2. **Preserve continuity.** Chat, Voice and proactive work share the same assistant identity and understanding. Switching input, layout or device should preserve relevant context, history and work in progress where authorized. Make limits visible. Never silently start an unrelated conversation.
3. **Respect the current context.** Use the exact authorized object, account and revision Dan meant. If the selection changes or becomes ambiguous, resolve that before acting. Continuity never grants new access, starts a microphone or authorizes another action.
4. **Choose the right medium.** Explain in conversation, show relationships visually and put editable work where Dan can use it. Give one coherent answer. A spoken observation can complement a visual without repeating every detail. Keep an accessible equivalent.
5. **Be useful without demanding attention.** Distinguish what belongs on Home from what justifies an interruption. Preserve useful information while refreshing it. Let expired or dismissed items go. Silence, missing data and a failed check mean different things.
6. **Keep facts and actions trustworthy.** Reuse the authoritative source. Keep estimates, reservations and actual costs distinguishable. Make progress, uncertainty and failure understandable. Confirm changes from evidence and avoid duplicate side effects when reconnecting.
7. **Challenge the approach.** If a request would fragment the experience, explain the concrete consequence, recommend a better path and give the trade-off. Invite disagreement. Respect Dan's decision and keep unrelated improvements separate.

## Stay responsive while work continues

**Hands-free control is the primary way to use Windows through Live 1.2.** Dan can watch the laptop or walk away. He can complete a task across apps without looking at the screen, touching the keyboard or mouse, or switching to Chat. The [Windows Vision architecture](vision-architecture.md) binds every contributor, including the Orchestrator. Live 1.2 continuously sees the authorized screen while listening and speaking. One fast Decision model chooses the next action. Codex CLI Computer Use executes it. Live verifies the visible effect and speaks the result, even in an unfamiliar app. The continuous Live path is mandatory. If it cannot work end to end, leave Windows Vision unavailable. No still images or alternative visual path are permitted.

**Keep the conversation full duplex.** Dan can speak while Jarvis is talking or operating the PC. He can answer a question, change direction or say “Stop” without waiting for a turn. Stop halts running work and leaves the call connected. If Dan takes over the PC, Jarvis yields immediately.

**A live camera or screen adds to what Jarvis understands.** Dan can still ask about yesterday’s calendar, draft an email or steer an action by voice or text. Across Chat and Voice on Windows and iPhone, the backend keeps the same conversation, memory, personal priorities, connected sources, tools, relevant Proactive Intelligence (PI) updates and work in progress available to Jarvis.

Jarvis should recognize what matters as soon as the evidence is clear, whether it comes from speech, text, a sound or a change in view. Aim for decisions in milliseconds when the moment matters. Dan should be able to point, correct, slow or stop an action while deeper reasoning or a lookup continues. Measure from the cue to the correct result Dan can see or hear. For a stop, that means when movement actually stops.

## Keep Jarvis capable

**Dan decides product limits, approval requirements and instructions.** Preserve Jarvis’s ability to reason, choose tools and create new ways to interact. Avoid unnecessary restrictions, confirmation steps and prescriptive instructions across every platform and the backend.

Get Dan’s explicit approval before adding a product limit, requiring him to approve or confirm an action, or adding or changing instructions that govern how Jarvis behaves. This applies equally to designs, prompts, tool rules, code and acceptance tests. Approval of a feature alone does not authorize extra rules.

First look for a way to preserve the capability and Dan’s freedom to interact. Show Dan the proposed rule or exact instruction, why it is needed, how it would affect him and the alternatives with their trade-offs. Distinguish verified platform requirements from product choices. Reviewers and the Orchestrator must flag any unapproved additions before release.

For example, a generated visual can respond continuously to speech and camera input together. Preserve Dan’s active session through redraws and compatible updates without repeated prompts. Keep Stop available and respect his choice of what to share and with whom.

## Connect what Jarvis knows

**Dan's vault is his personal knowledge graph across work, home and projects. Jarvis and PI connect it with live sources and synchronized data so he gets one picture.** Sources stay authoritative for live records such as mail, calendar and tasks. Synchronized stores support retrieval. The vault holds the durable people, projects, relationships, preferences, decisions and commitments, each with its provenance. It is not a bulk copy of a source.

Jarvis and PI read the existing notes and the current evidence before they answer or act, reconcile what has changed and take Dan's corrections as the latest word. They distinguish confirmed facts from inference wherever either appears, including in the vault. When something durable is worth keeping, they connect it to the notes that already exist, following the vault's working agreement, and do not create a duplicate. Chat, Voice and Home give the same answer from the same sources, and Dan can trace each claim back to them.

## Shared responsibility

**Assess every shared capability on Windows and iPhone by default.** Before assigning work, check how the same user journey works on both platforms. Cover implementation, interaction and testing on each, including when one client already supports the behaviour. Platform differences must be deliberate, justified and documented. The Orchestrator owns cross-platform acceptance and reports what was verified on each platform and what remains untested.

The Orchestrator owns the end-to-end outcome through delegation, integration and release. Give each contributor the same user journey, the context that must survive each handoff and a way to prove it. Identify who verifies the boundary between components. Developers and reviewers should flag a broken handoff even when their own component passes.

Judge completion by what Dan can do next. For example:

- **Speak → type → speak.** Start a plan aloud, mute the microphone, type a new constraint and ask a follow-up aloud after unmuting. The answer uses the typed constraint. History shows each turn once. A successful Send alone proves too little.
- **Walk away → act → follow up.** On a real Live 1.2 call, ask Jarvis to open Calculator, then say “Press seven”, “Press plus”, “Press five” and “Press equals”. Verify each change on screen and listen for “Twelve” on the same call. Time each action from the end of its spoken command to the correct visible effect. Report verification and spoken feedback separately.
- **Show → act → revisit.** Ask to see a week, open an event directly from the schedule and return to the conversation. The same schedule remains available without a second text list or a duplicate live panel.
- **Look up → steer → draft.** While Jarvis scrolls a shared document on Windows, ask who organized yesterday’s meeting about it. Stop on a particular line while the calendar lookup continues. In iPhone Chat, ask Jarvis to draft a note to the organizer about that line. Check both the stopping point and the unsent draft.
- **Read → draft → review.** Start a reply from a selected email. The editable draft belongs to that message, survives review and stays unsent until requested.

Select the smallest realistic check that crosses the affected boundary. Report what the evidence establishes, including whether it came from a simulation or a live session and which version is actually running. State any unverified step plainly.
