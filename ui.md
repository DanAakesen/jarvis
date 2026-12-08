# Jarvis UI map

Screens and widgets in source, by surface. See [behaviour](DESIGN.md), [appearance](docs/ui/style-guide.md), [requirements](PRODUCT.md) and [device acceptance](PLAN.md). List screens only when they exist.

## iPhone

Sidebar rows come from `JarvisDestination.sidebarItems`. Settings opens from the header gear; Voice and Workspaces are not sidebar rows. Shared controls and the orb come from `JarvisControls.swift`; page chrome comes from `JarvisPageHeader.swift`.

| Destination | What it shows | Main code |
| --- | --- | --- |
| **Home** | Up Next, Activity, Schedule and Pinned notes. Schedule opens Calendar; a pin opens its note on Home. **+** beside the composer opens note, task, workout and lift capture; it hides while typing or dictating. | `JarvisTodayScreen`, `JarvisTodayActivityCard`, `JarvisTodayGymSheet` |
| **Calendar** | From Home Schedule or the sidebar above Chat. Day and week timelines with timed and all-day events, day dividers in Week, month browsing and an agenda. Tap an event or agenda row to open the native editor and save or delete that event or its entire series. | `JarvisCalendarPage`, `JarvisCalendarTimeline`, `JarvisCalendarEventEditor` |
| **Chat** | The PI conversation: resumable replies, folding composer with dictation and photos, tool activity, generated views (including Maps), exact push targets and live Voice state. **Test a reply** uses a separate conversation. | `JarvisChatScreen`, `JarvisChatModel`, `JarvisComposerBar`, `JarvisChatBlockView`, `JarvisAppleMapsCard`, `JarvisRuntimeTestSheet` |
| **Voice** | Live GPT-Live call: stationary background orb, a caption toggle, Mute, Speaker and End, swipeable result cards with resize and per-call reopening, and a Live Activity. Live input is audio-only. | [`VoiceScreen`](apps/ios/Jarvis/VoiceScreen.swift), [`VoiceContentSlot`](apps/ios/Jarvis/VoiceContentPanel.swift), `VoiceAudioEngine`, `VoiceLiveActivityController` |
| **Notes** | Notes, Tasks and Graph switch: pinned tiles, a folder grid, live Markdown formatting with linked notes, editable tables and folder moves, task sheets with editable Personal/Work scope and the 3D Vault graph. | `JarvisNotesArea`, `JarvisNoteEditorSheet`, `JarvisNotesGraphView` |
| **Health** | Training, Steps, Sleep and Nutrition with separate periods and monthly history. Training includes session heart rate, workout kcal, body measurements and editable lifts. Nutrition has manual entry, attach-to-Chat and **Show more** for the selected period's meals. | `JarvisHealthArea`, `JarvisHealthCards`, `JarvisHealthBodyChart`, `JarvisHealthKitSync` |
| **Workspaces** | Results Jarvis generates and Dan opens: generated HTML apps and workspaces. | `WorkspacesView`, `GeneratedHTMLAppView`, `GeneratedWorkspaceView` |
| **Software Factory** | Needs you, grouped pipeline, search and releases. Task detail shares the delivery progress rail with Windows. The Lock Screen and Dynamic Island show its stage segments. | `JarvisFactoryArea`, `JarvisFactoryTaskDetailView`, `JarvisFactoryReleaseViews` |
| **Usage** | Daily costs for this or last UTC month; monthly bars for All. Breakdown by source, project or agent, with resource, Factory and tool details. | `JarvisUsageArea` |
| **Status** | The header shows one segment per service. Reported issues appear first. Check details includes working services between uses. Maintenance contains the mirror and smoke reports from `GET /status`. | `JarvisStatusArea` |
| **Proactive** | On iPhone, desktop and web, Inbox lists open items with All, Work and Personal filters. Items with unknown scope appear under All. Swipe left on an open finding to reveal **Dismiss**. Findings with icon-only **Useful** and **Show me fewer like this** feedback, reviews and the shared suggestions switch. Open **People and topics on X** for matching, delivery and monthly usage. The editor starts **What matters** at ten lines and offers an expand control. Edit scope, sources, limits, feeds and the advanced routine inline. The daily turn slider runs from 1 to 30 and defaults to 12 across iPhone and the desktop app. Read the latest digest decision and proactive outreach outcome, including a verified reason when delivery was held. Edit standing preferences in Settings → About me. | `JarvisProactiveArea`, `JarvisProactiveInlineSettings`, `JarvisXWatchView`; web [`InboxSection`](apps/web/src/InboxSection.tsx) and [`ProactiveSettings`](apps/web/src/ProactiveSettings.tsx); Windows [`InboxSection` and `ProactiveSettings`](apps/windows/src/ui/ProactiveSettings.tsx) |
| **Settings** | Appearance includes shared accents, Gradient, Frost, Glass, orb themes, Card glow, iPhone per-card colours and Advanced density, corners and motion. Instructions includes Soul, About me, and restore history. Settings also includes Proactive suggestions, Training and Nutrition targets, deployments, resources and sign-out. | `JarvisSettingsArea`, `JarvisSettingsEditorView` |
| **Banking** | Listed in the sidebar but not navigable. Out of scope until Dan sets its approval rules ([PLAN decision F](PLAN.md#open-decisions-af)). | `JarvisDestination.banking` |

Around the destinations: the opening screen (`JarvisOpeningView`, startup only), the lock and sign-in gate (`JarvisGateRootView`), the activity sheet, approval notifications and the shared task row (`JarvisTaskListRow`, used in Notes and Home).

Generated windows expand full-screen from the transcript and reopen the saved revision. Saved images reopen with a fresh authenticated link. Home and Chat share `JarvisComposerBar`; submitted photos appear immediately and remain retryable after upload failure.

## Apple Watch

The Watch dashboard opens Chat or an adaptive tile Menu in one tap, above the agenda, workouts, body fat, tasks and recent notes. **Chat** previews up to three lines of the draft; tapping Message or the draft opens native typing directly from the composer. Accepting an edit leaves the draft ready to send. Dictation replaces the composer with a full-width Stop button and appends the transcription to the draft. Send replaces the audio controls when the draft contains text. **Voice** has a focused call with Mute and End. Other destinations are **Tasks** (list, detail, edit, new), **Health**, **Workouts**, **Lifts** and lift capture, **Factory** and new task, **Agenda**, **Body Fat**, **Notes**, **Home** brief and **Nutrition**.

## Widgets and Live Activities

- **iPhone Home screen** ([bundle](apps/ios/Widgets/JarvisWidgets.swift)): Gym (small Steps and Workouts; medium 30-day body trends, seven daily step bars and seven-day totals for workouts and workout kcal; large weekly training), Software Factory, Upcoming and Home. Upcoming shows today's open tasks, then the first later task. Sign-out or launch without a session clears the snapshot, including during a refresh.
- **Live Activities:** Software Factory task, Voice call and a CarPlay-tracked calendar event.
- **Watch complications** ([bundle](apps/ios/WatchWidgets/JarvisWatchWidgets.swift)): rectangular Daily steps, Nutrition, Home, Tasks and Body Fat; circular Tasks Today, Dictate, Protein left, Voice Session and Log lift. Protein left shows progress toward the daily goal, displays remaining grams in the ring and opens Nutrition when tapped. Dictate opens Chat for capture into a draft; it does not send a message.

Widgets and Live Activities are glanceable summaries and routes back into the real screen. They are not second editors.

## Web

`apps/web` is the browser surface: a centred Jarvis stage for Chat and Voice, plus **Notes**, **Software Factory** (kanban, tasks, releases), **Usage**, **Status** and **Settings**. **Health** and **Proactive** are feature-gated. With push on but Proactive off, the Proactive item route opens only test items. `/daily` redirects to Health, `/knowledge` to Notes and `/tasks` to the task list in Notes.

## Windows

`apps/windows` is one Electron app that switches between an always-on-top widget and a desktop window; see its [README](apps/windows/README.md). The widget has Notes, Tasks and Chat tabs, a button that expands to the desktop window and a **More options** menu with the Orb only and Mini bar modes. The desktop sidebar (`apps/windows/src/chat/DesktopNavigation.tsx`) lists Home, Search (Ctrl+K), Chat, Notes, Tasks, Calendar, Factory, Health, Usage and Service status, with Settings in the footer; Appearance opens from Settings. Home (`apps/windows/src/home/HomeView.tsx`) shows the Activity, Calendar, Tasks, Notes, Factory and Usage widgets above a floating composer; **Edit Home** rearranges them. Desktop, widget and embedded-browser turns route to Jarvis. Voice can use a tab explicitly shared at call start. See the [backend contract](docs/ios/integration-contract.md#windows-turns-and-embedded-tabs).

## CarPlay

`JarvisCarPlayScene` shows Schedule (Today or Later), Notes (Pinned or Recent) and Tasks (Work or Personal), each with a Voice shortcut. Schedule pairs Calendar events and due tasks; an event can offer a call to a number in its location or tracking in a Live Activity. Tasks can be completed or moved to tomorrow. The car shows call controls. Foreground iPhone Chat follows the live transcript. CarPlay-generated visuals appear inline in iPhone Chat with manual expansion. See [dashboard behaviour](DESIGN.md#carplay) and [Apple capabilities](docs/ios/apple-capabilities.md).
