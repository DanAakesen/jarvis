# Jarvis design direction

Composition and behaviour. See the [style guide](docs/ui/style-guide.md) for appearance and controls and the [UI map](ui.md) for screens and code.

## Shared control geometry

Use Watch Up Next for depth. iPhone dashboard cards use the shared 16 pt baseline insets, the surface corner role from [Typography and spacing](docs/ui/style-guide.md#4-typography-and-spacing) and the [shared finish](docs/ui/style-guide.md#3-glass-and-surfaces). Card glow supplies the upper-left highlight. Centre controls in their hit targets; space them in the parent, use row surfaces for rows and keep pending buttons in place.

Use the shared swipe row for iPhone row actions. A horizontal drag slides the row aside and reveals individually spaced glass icon buttons with labels underneath. Clear the revealed area of the group or native row background so the page shows through behind the buttons and labels. Tap a button to act. A reverse swipe or a tap on the exposed row closes the actions. Keep VoiceOver actions available and vertical scrolling responsive.

`JarvisPageScaffold` and `JarvisScrollPageScaffold` use `JarvisPageChromeScaffold` for the floating title, safe-area inset, page background and navigation-bar treatment. Standard text sizes keep the title and glass actions on one row; accessibility text sizes give the title a full row and place actions on the following trailing row. A leading back action remains first in reading order. Status, Usage and Proactive use the scroll recipe; the People and topics on X subpage uses its leading-back option. Notes, Health and Factory use the shared page shell around their existing search, scroll, selection and navigation content. Notes keeps edge-swipe and success feedback between the header and dock; Health keeps its `ScrollViewReader`, pull refresh and footer inset; Factory keeps its activity notice, board/release content, segment row and bottom dock. Workspaces uses the same chrome and keeps its search footer as the next safe-area inset. Each screen keeps its own content, refresh action, selected state and navigation destinations. Preserve this division when adding pages.

`JarvisList` and `JarvisForm` own native iPhone list and form containers. Apply list style and editing behaviour at the call site. The note link picker keeps the system scroll background. The note reorder sheet keeps individual glass rows and its existing move actions.

Read the owner's accent and readable on-accent text from `JarvisPalette`. Generated charts in Chat and Workspaces share the same series colours and area fill through `JarvisChartStyle`.

The Chat bubble uses the resolved surface radius for its glass, outline and solid accessibility fill. Camera tiles in Chat and Voice use the same resolved radius for clipping.

Shared tiles resolve their surface radius once through the glass renderer so their visible corners match their interaction shape.

Sheets with default sizing share the background through `jarvisSheetChrome()`. Pass explicit detents for full, medium and fit-to-content variants and keep title and Save/Close actions in the existing navigation toolbar. `JarvisStateView` owns loading, empty and failure arrangement while each screen supplies its source-specific retry action. Notes uses the same state recipe with its existing body-sized secondary copy, 28 pt icon, spacing, padding and retry button.

## One living neural background

Use the shared orb and network. Chat, Voice and startup can be more active; other pages stay calm. Skip orbs in forms and sheets. Startup is not listening. On iPhone the page shows a dot grid instead of the network; it drifts slowly and holds still with Reduce Motion. Pushed iPhone pages keep left-edge Back and an accessible Back control. The bottom navigation and the More wheel replace the drawer; nothing to press sits at the top of an iPhone page. Keep focus, the last row and the bottom safe area clear.

## Chat

- **Composer.** Home and Chat share one resting row. Focus puts the editor above the controls; dismissing the keyboard folds it back to one line. Keep the dictation waveform visible and skip the transition with Reduce Motion. Stop dictation sends the recording for automatic language identification and appends the transcript to the editable draft.
- **Turn first.** Show submitted photos in the outgoing bubble while they upload. Keep draft edits off the transcript layout path. Resume the active or saved reply without resending. Normally follow only at the end; otherwise show **Jump to latest**. During CarPlay Voice, foreground Chat follows the live transcript as rows grow. Queue one typed turn during Voice.
- **Truthful status.** Show current Voice activity, not lingering Speaking. Name the known step; a slow stream isn't an error and a tap isn't proof of success. Share failure copy across channels; distinguish failed tools, interrupted replies and uncertain writes.
- **Chat header.** The title, the bell with the Needs you count and one search button. Keep Factory Live Activity notices in Factory and its task detail. Use the existing conversation controls for Chat failures and recovery.
- **Needs you.** A sheet with Needs you, Running and Updates tabs. Pending approvals are cards with the summary, the expiry and Decline and Approve; an approval Jarvis cannot honour (Change, an answer, Undo) is not drawn until the backend supports it. Each tab has its own empty state.
- **Plus popover.** Attach (Files, Photos), Camera, Share screen and Enable video; it replaces the earlier capture and test items.
- **Search results.** The field stays at the bottom over the dimmed page. Recent searches show first; typing groups matches by kind, best match lowest, with All, Notes and Tasks filters and matched letters marked. Ask Jarvis hands the words to Chat. A result opens in place with Open in Notes, which goes to the page, not the item. Sources without a search route (events, chat, health) are named in the empty state.
- **Tool tree.** Use an icon, action label and inline disclosure. While running, trace the outline and shimmer the label; don't pulse the icon. Any running child takes precedence, then failure, then refusal; show success only when all succeed. Status works without colour or motion. Omit counts and filler.
- **Result blocks.** Place results on the conversation background and retain them in history. Maps and HTML omit the host title. An HTML window starts as a compact, soft-edged preview; a vertical swipe scrolls Chat. Expand from the ellipsis to an interactive full-screen view. Close returns to the same conversation. Use a borderless ellipsis where available. Show date, place and units; put actions, source and issue time in the result menu. Charts use one scale per unit, gaps for missing data and View/Copy data. Keep a text alternative and ordinary prose unboxed.

Apple Maps shows a native map and verified local results or an explicit no match. Lead place rows with street, then business and locality. Accent the expanded row; show route distance or label it straight-line. Expand for an estimate and Directions. Allow a fresh lookup when a result expires. iPhone Voice speaks the estimate locally when audio is available.

## Voice

Keep one Voice screen without provider or speech settings. Show the real connection, capture, work and playback states. Speaking follows playback, not mute or a prior reply. Preserve caption order on reconnect. GPT-Live is audio-only. An explicitly shared Windows tab belongs to PI, not the audio provider. Stop unsupported visual capture and explain why.

**iPhone Voice.** Draw the filament orb: 320 pt above the state line and captions, 340 pt without captions, 216 pt behind a window with captions off, and dimmed and blurred behind a window with captions on. It grows out of the Voice button, follows the microphone while listening and playback while speaking, and holds still while covered. The state line (a 6 pt dot, the state, "try 2 of 8" while reconnecting) sits under it; captions show the current line large and earlier lines small and faint. The controls are CC, Mute, plus and an End pill, 52 pt, 38 pt from the bottom; they are dimmed until the call is live. The plus sheet lists Camera, Share screen, Enable or Disable video, Speaker and, after a window has been shown, Windows. Swipe passive content sideways to page; sliders and horizontal scrollers own their drags. Scroll the title with the full chart. Resize by vertical swipe; swipe down from the top to collapse. **Close** dismisses the window in view and **+ → Windows** reopens. Spoken previous, next and close use the same per-call selection. New calls start empty; results stay in Chat. Speaker switches between speakerphone and the system route. Swipe down on status to minimise. Longer captions scroll independently. Live Activity actions use primary accent; state uses secondary.

## Notes, Tasks and Graph

| Surface | Current direction |
| --- | --- |
| Library | Title row, folder/sort actions in the header menu, content, then the fixed Notes/Tasks/Graph switch and Search/+ row. At the vault root, Recently opened is collapsible and has a section gap below the pinned grid. A query swaps the mode switch for search scopes; clearing it restores the previous context. On reopen, show the last available rows while fetching fresh results. |
| Editor | Open the draft with Cancel and Done. Render formatting in place; reveal markers on the active line. Keep links and formatting above the keyboard. Return continues lists and ends an empty item. Insert an editable two-by-two grid with row and column controls. Save pipe tables as separate paragraphs for Obsidian. Save content and folder move together; preserve frontmatter, aliases and drafts on conflict. |
| Pins and order | Folder order and pins use the same reordering sheet and VoiceOver move actions. Changing folder order selects Manual; on failure show the stored order and the error. On Home and Notes, holding a pin opens Unpin and Delete. Unpin keeps the note in the vault. Delete reads the current note and asks for confirmation. An unresolved Notes pin shows its vault path and an Unpin button. |
| Tasks | Open the task directly on editable title, due date/time, priority and Personal/Work scope. Confirm changes with the header checkmark. Tasks inherit their source note’s scope until a task-specific override is saved. The source link always points to the original note. Reuse the shared task row in Notes and Home. |
| Graph | Project actual Vault nodes and links in 3D. Label top-level folder clusters, ring notes with open tasks, and show the actual open-task count in the selected-note preview when known. Depth and opacity carry hierarchy; explicit links are stronger than similarity. The preview opens the note. Pan, rotate and zoom under user control; never rotate the whole camera by itself. |

## Proactive and notification opening

- Keep **Findings** and the owner **Inbox** as separate sections inside Proactive. Inbox lists open notes and provides an accessible All, Work and Personal scope filter on iPhone, Windows desktop and web. Legacy notes without an explicit scope remain unclassified and appear only in All. The scope is returned separately from note text and never appears in excerpts.
- On iPhone, the **People and topics on X** card below Findings opens **X updates**. Add from the header. Each row previews the handle or topic and its delivery or pause state. Long matching instructions open in the editor. **Monthly X usage** shows post reads and estimated spend for each entry.
- The editor groups the Person or Topic match in one card and **Inbox only**, **Inbox + phone notification**, and the follow switch in another. **What matters** starts at ten lines and grows with the text. Expand gives it at least twenty lines.
- Findings precede Reviews, which show the next check, last outcome and expandable history. Swipe left to reveal Dismiss. Tap Dismiss or × to move a finding to Earlier. Show three initially and up to five more per tap. Accent-filled thumbs mark saved feedback: Useful or fewer similar findings; tap the latter again to undo. Web uses Useful/Wrong. Edit My preferences inline and keep the routine under collapsed Advanced. Preserve drafts on conflict; reload saved values and offer Retry.
- Proactive status distinguishes the latest digest decision from the latest ordinary Background PI outreach. For ordinary wakes, show sent, chose silence or held with the backend's verified reason; a saved scheduled Chat delivery counts as sent.
- **A reply push opens existing Chat.** Show one useful preview, not an approval summary. In Chat open the exact committed message without animating away from the target; allow Jump to latest. Watch waits until an active turn, dictation or Voice is idle and keeps the pending target across refresh. Proactive items and approval actions have distinct routes. If the target cannot load, show Chat's retry state, not another message.

## Watch

Chat (or Resume) and Menu share a slim surface with the saved finish, aligned with Up Next. Each gets half the row and a full tap target. At accessibility text sizes the actions stack. As a section heading scrolls out of view, its name appears at the leading edge of the toolbar beside the system clock. At the bottom, the title is Recent Notes. Whole section headings open their details.

Menu uses labelled symbol tiles that adapt to text size. Agenda and Notes show each date once. Factory groups work by status and opens long titles on tap. Up Next and Log lift use the saved primary accent.

Keep one Chat entry. Collapse to **Reply** in history only if no draft, dictation or call is active. At rest show Message, Dictate and Voice on one row; a draft wraps to three lines and Send replaces the audio controls. Use full 44 × 44 pt targets and native text editing. During dictation replace the composer with full-width Stop. Append the transcript to the draft without sending. Keep transient status above the action row.

In a focused Voice call, replace the composer and Start control with **Mute/Unmute** and **End**, keeping state and captions visible. End returns to the same Chat and reloads the stored turn; a partial live caption is not the saved reply. Recovery keeps the draft; a new attempt must not inherit a prior capture or get stuck at Starting. Show a reconnect/error and a way back to typing.

Circular complications draw their symbols and task count on a clear background. Voice uses the orb in full colour and a waveform on tinted or dimmed faces. The steps complication shows today's measured progress.

## Home, workspaces and utility pages

- **Home** is one day on one page, in this order: a sync notice when a source failed, the KPI card (kcal left, protein still needed, steps, sleep, energy; an absent value reads "Not available", never a placeholder number), the Today panel with the day timeline, the Due by today panel, then Pinned notes, and an offline line when the data is stale. The header holds the title and one search button. One unavailable source must not hide another card's data. Make a whole row tappable, reserve two title lines and truncate with an ellipsis.
- **Calendar** opens the day at 07:00 with ten hours in view. Scroll for earlier or later appointments. Day and Week share a time scale; the grid, all-day row, agenda and date headings use one time zone. Tap a timed or all-day timeline event, or an agenda row, to open the native editor sheet. Edit its title, start/end, all-day state, location and notes. Repeat supports daily, weekly, monthly and yearly schedules with weekdays, an interval, and an end date or count; end dates use the series start time zone while the date fields use the selected display time zone. Unrecognized Google recurrence stays unchanged unless the user chooses a new pattern. A recurring occurrence offers **This event** and **Entire series**; series editing loads the master and uses its version and date anchor. Delete names the selected scope and requires confirmation. Hold an appointment to move it. Hold an empty slot to preview a one-hour appointment, drag to adjust it in 15-minute steps, and release to open its draft. Day, Week, Month and Today sit directly above search and add in the footer.
- **Web stage and workspaces** keep the centred Jarvis stage on conversational surfaces, and reserve the workspace for user-opened results. On a phone keep a single primary surface; don't crowd Chat with a second desktop column or cover the composer with a floating menu. Opening or closing a Voice/Chat presentation should preserve workspace state, not delete work.
- **Factory** leads with Needs you, then the grouped pipeline. The task detail uses a glass progress rail with titles below the markers. Use the primary accent for the current stage and secondary for completed stages, with text or glyphs to distinguish outcomes. Selecting a stage shows its evidence and actions without changing the current stage. Live Activity shows the same stages as segments, with the Factory symbol, task status and elapsed time where space allows. Keep actions scoped to the project and never show a previous task's result while a new one loads.
- **Usage and Status** put the summary first. Usage discloses resource details for the selected period. Status leads with service issues and one segment per check. Keep maintenance separate. Show failures and their time until recovery; show a refresh error beside the last snapshot.
- **Health** stacks Training, Steps, Sleep and Nutrition with independent periods. Body trend filters actual readings by metric and period. Lift and workout sheets fit the weight/reps/sets row or session grid. Training pairs workout count with workout kcal. Today shows the selected session's measured heart rate; longer periods show daily kcal with drill-down. All has monthly kcal and a labelled last-30-days type breakdown. Label partial energy as a lower bound. Expand Workout types and Saved max lifts, including editable history. The footer has search and +. Scan meal attaches a photo to Chat without sending.
- **Settings** shows saved values and actionable errors. Appearance groups colours and material controls with the orb and theme. Advanced changes density, corner radius and motion on supported native surfaces. Per-card overrides change colour. Edit Soul and About me in Settings and review past versions in History and undo. Keep the sign-in and lock cover in effect during a pending response.

## CarPlay

Use native Schedule, Notes and Tasks tabs, each with two filters and the Voice orb. Show time and place in Schedule, expand notes in iPhone pin order, and open Tasks on Work with overdue first. Animate actual call state or hold still with Reduce Motion. Use small symbols in native targets: primary-tinted mic, accented slashed mic when muted, subdued red handset to end. Speak the answer; visuals stay inline in iPhone Chat until expanded. End returns to the selected tab. Apple owns system chrome. Neural backdrop: Swift 6.4+ and iOS 27+.

## Acceptance

Source and simulator results do not establish [device acceptance](PLAN.md#next-steps-and-blockers).

## Windows app

In the Chat browser pane, place Dan’s bookmarks bar below the address field. Folders and All bookmarks expand above the webpage. Selecting a bookmark opens it in the current embedded tab.

Click the docked orb to open Chat. Orb only and Mini bar share the centered header, staggered icon motion and a temporary accent trace. Dragging keeps the current view. The desktop adds a collapsible navigation rail, quick actions and a split, tabbed Chat panel. Both views share inline Notes and Tasks, the composer, live orb, neural pulses and owner Appearance. Reduced motion keeps static state cues.
