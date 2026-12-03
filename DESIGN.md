# Jarvis design direction

Composition and behaviour. See the [style guide](docs/ui/style-guide.md) for appearance and controls and the [UI map](ui.md) for screens and code.

## Shared control geometry

Use Watch Up Next for depth. iPhone cards use 16 pt insets, 24 pt continuous corners and the [shared finish](docs/ui/style-guide.md#3-glass-and-surfaces). Card glow supplies the upper-left highlight. Centre controls in their hit targets; space them in the parent, use row surfaces for rows and keep pending buttons in place.

## One living neural background

Use the shared orb and network. Chat, Voice and startup can be more active; other pages stay calm. Skip orbs in forms and sheets. Startup is not listening. Pushed iPhone pages keep left-edge Back and an accessible Back control. The right edge opens the drawer outside Voice results. Keep focus, the last row and the bottom safe area clear.

## Chat

- **Composer.** Home and Chat share one resting row. Focus puts the editor above the controls; dismissing the keyboard folds it back to one line. Keep the dictation waveform visible and skip the transition with Reduce Motion.
- **Turn first.** Show submitted photos in the outgoing bubble while they upload. Keep draft edits off the transcript layout path. Resume the active or saved reply without resending. Normally follow only at the end; otherwise show **Jump to latest**. During CarPlay Voice, foreground Chat follows the live transcript as rows grow. Queue one typed turn during Voice.
- **Truthful status.** Show current Voice activity, not lingering Speaking. Name the known step; a slow stream isn't an error and a tap isn't proof of success. Share failure copy across channels; distinguish failed tools, interrupted replies and uncertain writes.
- **Tool tree.** Use an icon, action label and inline disclosure. While running, trace the outline and shimmer the label; don't pulse the icon. Any running child takes precedence, then failure, then refusal; show success only when all succeed. Status works without colour or motion. Omit counts and filler.
- **Result blocks.** Keep results in the scrolling message and history, not a sheet. Place results directly on the conversation background. Maps and HTML omit the host title. In Chat, an HTML visual starts as a compact interactive preview with softly fading edges. A vertical swipe scrolls the conversation. Expand the visual from its ellipsis to scroll its contents in place. Use a borderless ellipsis beside the reply or tool activity when available. Show date, place and units with the result; put actions, source and issue time in its upper-right menu. Charts use one scale per unit, gaps for missing data, View data and Copy data. Keep a text alternative and leave ordinary prose unboxed.

Apple Maps shows a native map and verified local results or an explicit no match. Lead place rows with street, then business and locality. Accent the expanded row; show route distance or label it straight-line. Expand for an estimate and Directions. Allow a fresh lookup when a result expires. iPhone Voice speaks the estimate locally when audio is available.

## Voice

Keep one Voice screen without provider or speech settings. Show the real connection, capture, work and playback states. Speaking follows current playback, not mute or a prior reply. Preserve caption order on reconnect. GPT-Live is audio-only: stop unsupported visual capture and explain why.

**iPhone Voice.** Fix the orb behind captions and windows. Centre the 24 pt state below it when the full target fits above content; otherwise place it at the top. Listening is steady. Thinking shimmers and Speaking shimmers faster; Reduce Motion keeps text steady. Swipe sideways on passive content to change windows. Sliders and horizontally scrolling content own drags that begin inside them. Scroll the title with the content and show the full chart. Resize by grip or vertical swipe; swipe down from the top to collapse. **×** dismisses and **+ → Windows** reopens within the call. Spoken previous, next and close use the same selection. New calls start empty; results stay in Chat. Keep Mute, Speaker and End reachable. Speaker switches between speakerphone and the system route. Swipe down on status to minimise. Centre captions between the state and the bottom controls, or above the visible result card. Longer captions scroll independently. Live Activity actions use primary accent and state uses secondary.

## Notes, Tasks and Graph

| Surface | Current direction |
| --- | --- |
| Library | Title row, folder/sort actions in the header menu, content, then the fixed Notes/Tasks/Graph switch and Search/+ row. No Recent section. A query swaps the mode switch for search scopes; clearing it restores the previous context. On reopen, show the last available rows while fetching fresh results. |
| Editor | Open the draft with Cancel and Done. Render formatting in place; reveal markers on the active line. Keep links and formatting above the keyboard. Return continues lists and ends an empty item. Insert an editable two-by-two grid with row and column controls. Save pipe tables as separate paragraphs for Obsidian. Save content and folder move together; preserve frontmatter, aliases and drafts on conflict. |
| Pins and order | Folder order and pins use the same reordering sheet and VoiceOver move actions. Changing folder order selects Manual; on failure show the stored order and the error. On Home and Notes, holding a pin opens Unpin and Delete. Unpin keeps the note in the vault. Delete reads the current note and asks for confirmation. An unresolved Notes pin shows its vault path and an Unpin button. |
| Tasks | Open the task directly on editable title, due date/time, priority and Personal/Work scope. Confirm changes with the header checkmark. Tasks inherit their source note’s scope until a task-specific override is saved. The source link always points to the original note. Reuse the shared task row in Notes and Home. |
| Graph | Project actual Vault nodes and links in 3D. Label top-level folder clusters, ring notes with open tasks, and show the actual open-task count in the selected-note preview when known. Depth and opacity carry hierarchy; explicit links are stronger than similarity. The preview opens the note. Pan, rotate and zoom under user control; never rotate the whole camera by itself. |

## Proactive and notification opening

- On iPhone, Findings precede Reviews with the next check, last outcome and expandable history. A full left swipe on an open finding and its expanded × both move it to Earlier. Show three findings initially and reveal up to five more per tap. Findings have icon-only feedback beside their actions. A filled accent thumb marks a saved response. Thumbs up records usefulness; thumbs down requests fewer similar findings and toggles off on a second tap. The web offers Useful/Wrong ratings. Edit My preferences inline and keep the routine under collapsed Advanced. Keep drafts on conflict; reload saved values and offer Retry on failure.
- **A reply push opens existing Chat.** Show one useful preview, not an approval summary. In Chat open the exact committed message without animating away from the target; allow Jump to latest. Watch waits until an active turn, dictation or Voice is idle and keeps the pending target across refresh. Proactive items and approval actions have distinct routes. If the target cannot load, show Chat's retry state, not another message.

## Watch

Chat (or Resume) and Menu share a slim surface with the saved finish, aligned with Up Next. Each gets half the row and a full tap target. At accessibility text sizes the actions stack. As a section heading scrolls out of view, its name appears at the leading edge of the toolbar beside the system clock. At the bottom, the title is Recent Notes. Whole section headings open their details.

Menu uses labelled symbol tiles that adapt to text size. Agenda and Notes show each date once. Factory groups work by status and opens long titles on tap. Up Next and Log lift use the saved primary accent.

Keep one Chat entry. Collapse to **Reply** in history only if no draft, dictation or call is active. At rest show Message, Dictate and Voice on one row; a draft wraps to three lines and Send replaces the audio controls. Use full 44 × 44 pt targets and native text editing. During dictation replace the composer with full-width Stop. Append the transcript to the draft without sending. Keep transient status above the action row.

In a focused Voice call, replace the composer and Start control with **Mute/Unmute** and **End**, keeping state and captions visible. End returns to the same Chat and reloads the stored turn; a partial live caption is not the saved reply. Recovery keeps the draft; a new attempt must not inherit a prior capture or get stuck at Starting. Show a reconnect/error and a way back to typing.

Circular complications draw their symbols and task count on a clear background. Voice uses the orb in full colour and a waveform on tinted or dimmed faces. The steps complication shows today's measured progress.

## Home, workspaces and utility pages

- **Home** opens with Up Next. Its date tile and relative time identify the next appointment or task. Expand Activity to inspect workouts and Schedule to see more tasks and appointments. The compact disclosure row stays tappable across its width. Pinned notes follow Schedule in Notes pin order and open the editor directly. On Home and Notes, every pinned tile reserves two title lines and truncates longer titles with an ellipsis, keeping the icons and location labels aligned across the grid. Each card can show data while another source is unavailable.
- **Calendar** opens the day at 07:00 with ten hours in view. Scroll for earlier or later appointments. Day and Week share a time scale; the grid, agenda and date headings use one time zone. Hold an appointment to move it or expand its agenda row to edit. Hold an empty slot to preview a one-hour appointment, drag to adjust it in 15-minute steps, and release to open its draft. Day, Week, Month and Today sit directly above search and add in the footer.
- **Web stage and workspaces** keep the centred Jarvis stage on conversational surfaces, and reserve the workspace for user-opened results. On a phone keep a single primary surface; don't crowd Chat with a second desktop column or cover the composer with a floating menu. Opening or closing a Voice/Chat presentation should preserve workspace state, not delete work.
- **Factory** leads with Needs you, then the grouped pipeline. Keep actions scoped to the project and never show a previous task's result while a new one loads.
- **Usage and Status** put the summary first. Usage breaks down the selected period and discloses resource details. Status leads with reported service issues and a segmented bar showing one state per check. Configured Foundry services and the runner stay working during inactivity. Show actual failures with their time until recovery. Keep maintenance separate. Show a refresh error alongside the last snapshot.
- **Health** stacks Training, Steps, Sleep and Nutrition with independent periods. Body trend filters actual readings by metric and period. Lift and workout sheets fit the weight/reps/sets row or session grid. Training pairs workout count with workout kcal. Today shows the selected session's measured heart rate; longer periods show daily kcal with drill-down. All has monthly kcal and a labelled last-30-days type breakdown. Label partial energy as a lower bound. Expand Workout types and Saved max lifts, including editable history. The footer has search and +. Scan meal attaches a photo to Chat without sending.
- **Settings** shows saved values and actionable errors. Appearance shares the Gradient, Frost and Glass finish; per-card overrides change colour only. Keep the sign-in and lock cover in effect during a pending response.

## CarPlay

Use native Schedule, Notes and Tasks tabs, each with the shared Voice orb and two filters. Show time and place in Schedule, expand pinned notes in iPhone pin order, and open Tasks on Work with overdue first. Animate the orb for actual call state; show a still pose with Reduce Motion. Use small outline symbols in the native button targets. The live microphone has a soft primary tint and switches to an accented, slashed microphone when muted. End uses a subdued adaptive red handset. Speak the answer and place CarPlay visuals inline in iPhone Chat. Expand opens a visual on demand. End returns to the selected tab. Apple owns system chrome. The neural backdrop requires Swift 6.4 or later and iOS 27 or later.

## Acceptance

Source and simulator results do not establish [device acceptance](PLAN.md#next-steps-and-blockers).

## Windows app

In the Chat browser pane, place Dan’s bookmarks bar below the address field. Folders and All bookmarks expand above the webpage. Selecting a bookmark opens it in the current embedded tab.

Click the docked orb to open Chat. Orb only and Mini bar share the centered header, staggered icon motion and a temporary accent trace. Dragging keeps the current view. The desktop adds a collapsible navigation rail, quick actions and a split, tabbed Chat panel. Both views share inline Notes and Tasks, the composer, live orb, neural pulses and owner Appearance. Reduced motion keeps static state cues.
