# Jarvis UI map

Screens and widgets in source, by surface. [DESIGN.md](DESIGN.md) owns behaviour, the [style guide](docs/ui/style-guide.md) owns appearance, [PRODUCT.md](PRODUCT.md) owns requirements, and [PLAN.md](PLAN.md) owns device acceptance. In source does not mean accepted on a phone or Watch.

Update this page in the same change that adds, removes, renames or retires a screen. Do not record designs here until they exist.

## iPhone

Sidebar rows come from `JarvisDestination.sidebarItems`. Settings opens from the header gear; Voice and Workspaces are not sidebar rows. Shared controls and the orb come from `JarvisControls.swift`; page chrome comes from `JarvisPageHeader.swift`.

| Destination | What it shows | Main code |
| --- | --- | --- |
| **Home** | Up Next, Activity, Schedule and Pinned notes. Schedule opens Calendar; a pin opens its note on Home. **+** beside the composer opens note, task, workout and lift capture; it hides while typing or dictating. | `JarvisTodayScreen`, `JarvisTodayActivityCard`, `JarvisTodayGymSheet` |
| **Calendar** | From Home Schedule or the sidebar above Chat. Day and week timelines, day dividers in Week, month browsing and inline event cards for the primary Google Calendar. | `JarvisCalendarPage`, `JarvisCalendarTimeline` |
| **Chat** | The one PI conversation: resumable replies, a folding composer with plus menu and dictation, tool activity, generated blocks (charts and Apple Maps), photos, exact reply targets from pushes, follow-latest and live Voice state. **Test a reply** in the plus menu uses a separate conversation. | `JarvisChatScreen`, `JarvisChatModel`, `JarvisComposerBar`, `JarvisChatBlockView`, `JarvisAppleMapsCard`, `JarvisRuntimeTestSheet` |
| **Voice** | Live GPT-Live call: stationary background orb, captions, Mute, Speaker and End, swipeable result cards with resize and per-call reopening, and a Live Activity. The current Voice backend is audio-only; camera and screen controls do not imply live visual input. | `VoiceScreen`, `VoiceContentPanel`, `VoiceAudioEngine`, `VoiceLiveActivityController` |
| **Notes** | Notes, Tasks and Graph switch: pinned tiles, a folder grid, live Markdown formatting with linked notes, editable tables and folder moves, task sheets with editable Personal/Work scope and the 3D Vault graph. | `JarvisNotesArea`, `JarvisNoteEditorSheet`, `JarvisNotesGraphView` |
| **Health** | Training, Steps, Sleep and Nutrition with separate periods and monthly All history. Training shows workout count, workout kcal, Today session heart rate, workout types and editable lift history. Body trend shows individual measurements. Nutrition can log a meal, attach a photo to Chat or expand **Show more** to see meals for the selected period, newest first, with their time, calories and recorded macros. | `JarvisHealthArea`, `JarvisHealthCards`, `JarvisHealthBodyChart`, `JarvisHealthKitSync` |
| **Workspaces** | Results Jarvis generates and Dan opens: generated HTML apps and workspaces. | `WorkspacesView`, `GeneratedHTMLAppView`, `GeneratedWorkspaceView` |
| **Software Factory** | Needs you, grouped pipeline, search and releases, with task detail, creation and Live Activities. | `JarvisFactoryArea`, `JarvisFactoryTaskDetailView`, `JarvisFactoryReleaseViews` |
| **Usage** | Spend shows daily costs for the current UTC month to date or the last full UTC month. All shows one bar per month. Cost groups the selected spend by source, project or agent. Tap a bar for its UTC dates and cost. Expand resources, linked Factory tasks or tool counts for details. | `JarvisUsageArea` |
| **Status** | The header shows one segment per service. Reported issues appear first. Check details includes working services between uses. Maintenance contains the mirror and smoke reports from `GET /status`. | `JarvisStatusArea` |
| **Proactive** | Swipe left on an open finding to dismiss it. Findings with icon-only **Useful** and **Show me fewer like this** feedback, reviews and the shared suggestions switch. Edit scope, sources, limits, feeds, My preferences and the advanced routine inline. | `JarvisProactiveArea`, `JarvisProactiveInlineSettings` |
| **Settings** | Appearance with shared iPhone and Watch accents, Gradient, Frost and Glass sliders, plus orb themes, shared Card glow and iPhone per-card colours, **Proactive suggestions**, Training and Nutrition targets, deployment and resource views, and sign-out. | `JarvisSettingsArea`, `JarvisSettingsEditorView` |
| **Banking** | Listed in the sidebar but not navigable. Out of scope until Dan sets its approval rules ([PLAN decision F](PLAN.md#open-decisions-af)). | `JarvisDestination.banking` |

Around the destinations: the opening screen (`JarvisOpeningView`, startup only), the lock and sign-in gate (`JarvisGateRootView`), the activity sheet, approval notifications and the shared task row (`JarvisTaskListRow`, used in Notes and Home).

Generated windows stay in the transcript. The expand icon opens a full-screen interactive view. Close returns to Chat, and reopening loads the saved revision. Compact HTML previews have soft edges and let the conversation scroll. Long-press a preview for its data actions.

Generated images stay with their chat reply and can be reopened from history. Opening a saved image fetches a fresh, owner-authenticated image link.

Home and Chat share the folding `JarvisComposerBar`. Sending moves attached photos into the outgoing message immediately. A failed upload keeps the attachments available for retry.

## Apple Watch

The Watch dashboard opens Chat or an adaptive tile Menu in one tap, above the agenda, workouts, body fat, tasks and recent notes. **Chat** previews up to three lines of the draft; tapping Message or the draft opens native typing directly from the composer. Accepting an edit leaves the draft ready to send. Dictation replaces the composer with a full-width Stop button and appends the transcription to the draft. Send replaces the audio controls when the draft contains text. **Voice** has a focused call with Mute and End. Other destinations are **Tasks** (list, detail, edit, new), **Health**, **Workouts**, **Lifts** and lift capture, **Factory** and new task, **Agenda**, **Body Fat**, **Notes**, **Home** brief and **Nutrition**.

## Widgets and Live Activities

- **iPhone Home screen widgets** ([bundle](apps/ios/Widgets/JarvisWidgets.swift)): Gym (small Steps and Workouts, medium 30-day weight, lean mass and body fat trends followed by Daily steps (seven daily bars and the latest count for today) and a 7d footer for workout count and workout active kcal, and large weekly training history), Software Factory (small Status and Done, plus medium and large), Upcoming and Home (each in small, medium and large). All sizes start with content. Upcoming shows open tasks due today, followed immediately by a divider and the first later task. Upcoming widgets wrap task titles when space permits and display vault emphasis as plain text. Signing out or launching without a stored token clears the widget snapshot and reloads timelines. An in-flight refresh cannot restore the cleared data.
- **Live Activities:** Software Factory task, Voice call and a CarPlay-tracked calendar event.
- **Watch complications** ([bundle](apps/ios/WatchWidgets/JarvisWatchWidgets.swift)): rectangular Daily steps, Nutrition, Home, Tasks and Body Fat; circular Tasks Today, Dictate, Protein left, Voice Session and Log lift. Protein left shows progress toward the daily goal, displays remaining grams in the ring and opens Nutrition when tapped. Dictate opens Chat for capture into a draft; it does not send a message.

Widgets and Live Activities are glanceable summaries and routes back into the real screen. They are not second editors.

## Web

`apps/web` is the browser surface: a centred Jarvis stage for Chat and Voice, plus **Notes**, **Software Factory** (kanban, tasks, releases), **Usage**, **Status** and **Settings**. **Health** and **Proactive** are feature-gated. With push on but Proactive off, the Proactive item route opens only test items. `/daily` redirects to Health, `/knowledge` to Notes and `/tasks` to the task list in Notes.

## CarPlay

`JarvisCarPlayScene` shows Schedule (Today or Later), Notes (Pinned or Recent) and Tasks (Work or Personal), each with a Voice shortcut. Schedule pairs Calendar events and due tasks; an event can offer a call to a number in its location or tracking in a Live Activity. Tasks can be completed or moved to tomorrow. The car shows call controls. Foreground iPhone Chat follows the live transcript. CarPlay-generated visuals appear inline in iPhone Chat with manual expansion. See [dashboard behaviour](DESIGN.md#carplay) and [Apple capabilities](docs/ios/apple-capabilities.md).
