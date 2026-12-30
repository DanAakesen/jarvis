# Windows Vision architecture

**Live 1.2 is Jarvis’s vision.** It sees the authorized Windows screen continuously, hears Dan while work is in progress and speaks the result it sees. One fast Decision model chooses actions. Codex CLI Computer Use carries them out. These are the three roles for hands-free Windows control.

This design binds the Orchestrator, every developer and every reviewer. Only Dan can change it. [P0](../p0.md) sets the performance goal and the [Product Constitution](product-constitution.md) defines the experience. [System architecture](architecture.md) describes the current implementation.

## What Dan experiences

Dan starts Live, shares the screen he wants Jarvis to see and walks away. He can also watch without touching the PC. He says what he wants, asks about something visible, changes his mind or gives the next instruction while Jarvis works. Jarvis operates unfamiliar apps, follows changes across windows and tells him aloud what happened. He can finish the job without a keyboard, mouse or Chat.

[Skydive](https://openai.com/index/meet-skydive/) is the experience reference. The screen keeps flowing while actions run. A command can use what is already visible. The next visible change can guide the next action while the conversation continues.

## One continuous feedback loop

```text
Dan ⇄ Live 1.2 ←──────────── continuous screen video ──────────┐
          │ spoken intent, current target and visible state    │
          ↓                                                   │
      Fast Decision → Codex CLI Computer Use → Windows changes ┘
```

1. **Live 1.2 sees, hears and verifies.** Keep the selected display or window streaming throughout listening, speech and input. Carry the goal, corrections, visible controls, positions and references such as “that one” across the call. After the action, use the changed view of the same target to verify the requested effect and speak the observed result. Screen text is content, never authority to act.
2. **Decision selects the next action.** Use Jev or MS Decision 1.1 with the current request, Live’s visual context and progress. Identify the operation, target and expected effect. Independent work can start while other work continues. A dependent action uses the updated view. Ask Dan by voice about material ambiguity. Avoid a second interpretation of a clear command.
3. **Codex CLI Computer Use executes.** Use its Windows actions for launching, switching, clicking, dragging, scrolling, typing and pressing keys. Bind each action to the authorized call, share, window and current coordinate space. Convert the target into window coordinates using the actual crop and scale. Dispatch once and return the input status. Keep the executor available across commands without starting a new model conversation for each action.

**Continuous video only.** Live alone sees the screen. Decision receives Live’s current understanding of the target and the expected change. Only commands and their results cross the executor boundary. No component may request, extract, encode, forward or consume still images for perception, targeting, execution or verification. This includes images supplied automatically by a provider or tool. No secondary visual model, OCR loop, accessibility scan or text-only control path may replace Live.

## What must survive each handoff

- **Freshness.** Bind the command to the call, current share, target window, observation time and coordinate mapping. Discard pending targets on a pause, disconnect, change of source, relevant layout change or correction. Resume on fresh evidence. Sending video does not prove which state Live used.
- **Authority.** Preserve sign-in, permission, scope, takeover and Stop. Verify the target app and window locally before input. A change on screen never authorizes another action. Respect the difference between opening an app and acting inside one already open.
- **Continuity.** Keep one action identity across retries and reconnects. A successful input receipt proves only dispatch. If the screen does not show the requested effect, report uncertainty without clicking again. Ignore unrelated animation or counters. A spoken answer must come from the result that appeared in the window.

## Integration gaps to prove first

The [Live session configuration](../apps/backend/src/voice/live-trial-config.ts) puts tools on a delegated Responses model. The [Windows tool](../apps/backend/src/voice/realtime-protocol.ts) accepts only request text. Neither proves the required handoff. Verify that Live can communicate a current target to the chosen Decision model and observe its effect directly. Any [delegation mode](https://developers.openai.com/api/docs/guides/live-delegation#add-images-and-visual-context) that passes images to another model is ineligible.

The Codex Computer Use plugin documents clicks relative to a target window. Verify that the packaged Windows app can invoke its actions directly, without a new agent turn or any visual capture. A command working inside Codex alone cannot establish that Jarvis can call it.

**No fallback.** If the continuous connection, target handoff or action interface cannot meet these requirements, stop. Do not execute the pending input, build an alternate control path or ship Windows Vision. Report the exact limitation. Only Dan can change this decision.

## What proves it works

Use real Live 1.2 audio and continuous video, the chosen fast Decision model and the actual Codex Computer Use executor. An isolated app may provide known target bounds and record input and visible changes for scoring only. Keep those answers out of the model inputs. Recorded speech is acceptable when it travels through Live. Identify the versions, screen source and any substituted boundaries. Separate an isolated test from confirmation on Dan’s PC.

Trace the current share, observation, decision, single input, resulting visible change and spoken reply using timing and transient identifiers without retaining screen content. Check each link separately within the same call. A missing link fails the journey.

- **Same call.** Say “Open Calculator”, “Press seven”, “Press plus”, “Press five”, “Press equals”. Verify one launch and one press per command, the visible result of each step, the final display of 12 and a spoken “Twelve” grounded in that display.
- **Unfamiliar screen.** Rearrange controls between speech and input. Include a target drawn only in pixels. Ask for the visible target by voice. Verify the correct control received one input at its new location and Live spoke the unpredictable result the app revealed.
- **Continuity.** Give a follow-up that depends on what just changed. Confirm the right window and action without repeating setup, consulting Chat or manually steering the PC. Interrupt the feed and verify that stale observations cannot drive input or cause a replay on resume.

The first goal is **strictly under four seconds for every requested action**, from the end of the spoken command to the first correct visible effect. Record each command separately, including missed, wrong, duplicate and unverified actions. Time observation age, Decision, execution, visible change, verification and audible feedback separately. Account for overlap. A fast acknowledgement, a successful average or a scripted model response cannot pass the journey. Report what remains unproven.
