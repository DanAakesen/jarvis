# Windows Vision architecture

**Required architecture for hands-free Windows control through Live 1.2.** This document governs design, cleanup, implementation, review and acceptance. [System architecture](architecture.md) describes the current implementation. [P0](../p0.md) sets the performance goal and the [Product Constitution](product-constitution.md) defines the experience.

## Binding rule

Every Windows Vision decision must use the current screen state from the continuously updated screen feed sent to Live 1.2. This applies to the Orchestrator, every agent and every contributor. Only Dan can authorize a different architecture. If a platform limitation breaks this connection, document the specific gap and bring it to Dan. Do not silently substitute another path or call a partial result complete.

Use the live video stream itself for perception, targeting and verification. No screenshots, screenshot polling or independent still-image capture at any stage of Windows Vision. Reading a frame directly from the running stream preserves its connection to the live view.

## What Dan experiences

Dan starts Live, shares the screen he wants Jarvis to see and walks away. He can also watch without touching the PC. He says what he wants, asks about something visible, changes his mind or gives the next instruction while Jarvis works. Jarvis operates unfamiliar apps, follows changes across windows and tells him aloud what happened. He can finish the job without a keyboard, mouse or Chat.

## One continuous feedback loop

```text
       Dan speaks and hears results
                    ↕
    Live 1.2 · full-duplex conversation
                    ↕ goal, context, progress, evidence
    ┌──→ Live 1.2 and Vision receive the same screen feed
    │               ↓
    │    Decision chooses the next action
    │               ↓
    │    Windows executes once on that target
    │               ↓
    └─── Updated screen shows the effect
```

**Keep the screen current while Dan speaks and while Windows acts.** Vision supplies the visible state to Decision. The next observation verifies the last action and informs the next one. This loop continues for the same task across follow-ups. A change on screen updates context without authorizing an action.

| Component | Responsibility |
| --- | --- |
| Live 1.2 | Keep listening and speaking. Carry the conversation, current goal, references such as “that one”, corrections and work in progress. Hand the action loop the current intent with its visual context. Report verified outcomes aloud. |
| Vision | Observe the actual pixels of the authorized display or window. Identify visible targets, their positions and what changed. Accessibility data and OCR can help locate or confirm a target. A control drawn only in pixels must also be usable. |
| Decision | Combine the current request, visual evidence and progress. Choose the next operation and target, identify the expected effect, or recognize that the task is complete. Resolve material ambiguity with Dan by voice. |
| Windows | Execute general operations such as opening or switching an app, moving, clicking, dragging, scrolling, typing and pressing keys. Map screen coordinates to the current display and scale. Return what was attempted and observe the resulting screen. |

## How the parts stay connected

1. **Share the observation.** Associate the current view with the call, selected display or window, capture time, frame identity and coordinate space. Keep the latest useful view ready for a command. Refresh when the view changes. Slow processing of an old frame must not displace a newer one.
2. **Carry context through the tool call.** The existing Live media track goes to the provider. The backend currently receives a text request through `control_windows` and cannot read that track. Connect Vision to the same active capture source that supplies Live 1.2. Carry a reference to the current frame and its scope through the decision and execution path. A separate screenshot taken after a text request, a UI tree or a cached caption cannot replace the stream. The client can demonstrate which frames it sent and used. Only claim provider perception when there is evidence.
3. **Decide against the screen.** Reuse the known task and visual state across actions. Avoid routing a clear Windows follow-up through an unrelated agent or repeating the same interpretation at every layer. Keep model work off the path to input when the answer is already available. Use a single general path across applications. A list of app-specific commands, fixed coordinates or a required UI tree cannot deliver this experience.
4. **Act once.** Tie the operation to the current request and target. If a window moved, a tab changed or a correction superseded the instruction, use the new evidence before acting. A reconnect or delayed response must not repeat an input. Preserve existing permission, privacy, takeover and Stop behavior. Keep the conversation available throughout.
5. **Observe, verify and speak.** Compare the expected effect with the updated view of the same target. Ignore unrelated animation or counters. If the outcome is uncertain, report that without repeating the click. When an action reveals a result, return only the new result shown in that window. If it cannot be read, leave it out. Live should speak the observed answer. A successful input dispatch alone cannot establish what appeared.

## What proves it works

Use the real Live 1.2 voice and screen path, the real decision and vision models and the shipping Windows executor. The application under test may be isolated. Recorded speech is acceptable when it travels through Live. Identify the exact software versions, models, screen source and any substituted boundaries. Separate an isolated test from confirmation on Dan's PC.

For each action, trace the live share, frame used for the decision, selected target, single input and subsequent frame showing the effect. Use timing and transient identifiers without retaining screen content. Change the view between speech and input and verify the decision follows the current view. With the feed interrupted, demonstrate that stale pixels or text alone cannot drive a screen action. Resume with fresh evidence, without replaying input. Treat a missing connection between the stream and the decision as a failed architecture check.

- **Same call.** Say “Open Calculator”, “Press seven”, “Press plus”, “Press five”, “Press equals”. Verify one launch and one press per command, the visible result of each step, the final display of 12 and a spoken “Twelve” grounded in that display.
- **Unfamiliar screen.** Move and rearrange controls, change their labels and include a target drawn only in pixels. Ask for the visible target by voice. Have the app reveal an unpredictable result. Verify the correct effect and spoken result after the layout changes. This checks both visual targeting and the source of the answer.
- **Continuity.** Give a follow-up that depends on what just changed. Confirm the right window and action, without repeating setup, consulting Chat or manually steering the PC.

The first goal is **strictly under four seconds for every requested action**, from the end of the spoken command to the first correct visible effect. Record each command separately, including missed, wrong, duplicate and unverified actions. Time tool selection, decision work, frame age, input, visible change, verification and audible feedback separately. Account for overlap. A fast acknowledgement, a successful average or a scripted model response cannot pass the journey. Report what remains unproven.
