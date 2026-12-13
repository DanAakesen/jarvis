# Factory, desktop

The Floor tab: every active task as a line through the real steps, Queued, Coding, PR open, Checks, Review, Merge queue, Merged. Steps a task does not need (review, merge queue) have no stop on its line.

- Tasks are sorted furthest along first, so the tokens form a diagonal from merged down to queued.
- Colour of the token says who has the ball: the primary colour when an agent is working, grey when waiting on GitHub, caution when it needs you, critical when blocked.
- Motion: a light runs along the finished part of each line, the stretch after a working token flows, the token of a working task pulses, and waiting text carries the text shimmer. All of it follows the motion setting and stops with Reduce Motion.
- Every task and agent carries a tag for where it runs: Foundry (hosted), or a local agent app on this PC: Claude, Codex, Copilot app or T3. No other sources. The floor filters on each of these and on project.
- Agents lists the hosted sessions in Foundry (up to the parallel limit) and the local sessions, each with its state and last sign of life.
- Shipped lists merged pull requests with their deployment status.

Steps and pull-request state come from GitHub. Agent, sandbox, session state, heartbeat, activity, attempts, tokens and cost come from the Factory runtime.
