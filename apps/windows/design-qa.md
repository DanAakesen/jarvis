# Windows widget interaction QA

## Dropdown placement regression check

Open Release review in Notes in the side preview, then open Folder. Check the full viewport. The list should match the field width, align with its left edge and start 4px below it. Open Priority near the bottom of a task and check the same gap above the field. Escape should dismiss only the list.

Repeat with the production Electron build. Verify Folder and Source note by pointer and Priority by keyboard. Inspect the rendered options as well as the field because CSS optimization can affect the open picker independently.

Final result: **passed** for the implemented visual interaction slice. Native
pointer and physical multi-monitor acceptance remain test gaps, detailed below.

## Visual truth and evidence

- Selected source: `design/concepts/2026-11-15-round-3-hover-click/01-seamless-fold.png`
  (1536 × 1024 composite storyboard). Rest reference:
  `design/concepts/2026-11-15/04-edge-pocket.png`.
- Implementation: http://127.0.0.1:5178, plus the production Electron app loaded
  from `dist/index.html?native=1`.
- Full-view evidence: `design/qa/2026-11-16/hover-preview.jpg` and
  `design/qa/2026-11-16/final-preview.jpg`, each 638 × 923 pixels at a
  638 × 923 CSS-pixel preview viewport. Additional captures cover 1366 × 768 and
  390 × 844. The native window capture reflected Windows' 150% display scaling.
- States compared: right-edge hover and Notes selected/open, dark appearance.
  Source and implementation were opened together in the same comparison input,
  including a second comparison of the final captures after the interaction fixes.
- Density normalization: the generated source is a composite, with no declared
  CSS size or DPR. Compare the orb/row relationship and persistent header rather
  than treating its composite pixels as a desktop viewport. The implementation
  uses a 56 CSS-pixel orb inside a 64-pixel header, up to 412 pixels wide.
  No numerical pixel-fidelity score is claimed. A separate crop was unnecessary
  because the complete row and shell are legible in the 638-pixel captures.

The curved row wraps the shared orb, keeps Notes/Tasks/Chat equally prominent,
and unfolds into the same continuous surface. Selection uses a neutral fill.
The shared live orb intentionally replaces the generated board's approximate
orb image. User-requested scope excludes all illustrated forms, lists, chat and
voice content: labelled empty shells are intentional, not unfinished controls.
The browser's surrounding stage/edge controls are a review harness and do not
appear in the native widget.

## Findings and correction history

1. Narrow bottom-center hover could move the orb horizontally. Bound the row by
   available inward space and use icon-only navigation when needed. Expanded
   anchoring checks now cover every edge and three positions on four work areas.
2. More could extend outside a narrow or bottom viewport. Clamp its horizontal
   position and lift the row when vertical room is needed. Post-fix evidence:
   `design/qa/2026-11-16/narrow-overflow.jpg` (390 × 844); all menu items visible.
3. Keyboard order reached the orb after the header. Move the orb before the
   navigation in DOM order; observed Tab now moves orb → Notes, and Enter opens
   Notes. Give section panels separate IDs during overlapping exit animation.
4. Remove stale renderer-side hit-test caching; the main process deduplicates
   native interactivity changes. Focus and keyboard reveal enable interactivity.
   Native pointer acceptance could not be completed because the CUA tool reported
   PickerHost.exe over the target, even after raising and refocusing Electron.

Post-fix full-view comparison found no remaining actionable P0/P1/P2 visual
differences within the agreed scope. Final captures show the same header in hover
and open states; there are no radial lines, orange outlines or filled orange
controls. Typography, spacing, focus state, selected surface and reduced-motion
fallback were inspected. Actual view content is the next separate design slice.

## Checks performed

- Node 22.23.3: TypeScript check and Vite production build pass.
- All 54 state/geometry tests pass: screen bounds, negative-coordinate monitors,
  narrow work areas, anchoring, interrupted state changes, persistent selection
  and dismissal ordering. These are synthetic geometry checks, not device proof.
- Four shared orb source files match the existing web files byte for byte.
- Browser: rest/hover, all four edges, click Notes/Tasks/Chat, rapid switching,
  persistent header, keyboard selection, Escape hierarchy, More, outside/reset
  dismissal, drag from right to left, reduced motion and solid surface toggles.
- Browser widths: 1366, 638 and 390 CSS pixels. No horizontal document overflow
  at 390; compact navigation retains accessible names. Bottom opening and More
  remain inside the stage. Spring movement was observed during state changes.
- Native production Electron: local-file launch, transparent window rendering,
  keyboard reveal, Notes opening, section switching in development, Escape,
  Shift+F10 menu, bottom-edge selection/unfold and return to right-edge rest.
  The production app remains running for review.
- Browser console error/warning check returned no entries after final flows.
- Root package/lockfile and existing iOS/backend/PC-bridge code unchanged.

## Remaining acceptance gaps

Native pointer clicks, click-through margins, dragging across physical monitors,
mixed DPI, display removal and ultrawide hardware were not verified by automation.
The native click tool was blocked by the Windows PickerHost overlay; keyboard and
browser checks do not establish those outcomes. Startup placement is session-only.
No installer, auto-start, full app or service integration is included.

Follow-up: owner reviews feel and bottom lift in the running native app before
the dedicated windows are designed. These gaps do not change the implemented
scope or imply physical-device acceptance.

final result: passed

## Continuous attachment follow-up — 15 November 2026

Owner direction supersedes the original detached cradle: one continuous rim,
no gap, and curved shoulders flattening into the screen edge. The shared orb
painter is unchanged. DockAttachment uses a single filled contour with tangent
joins; its outline initially folded toward a circle while the hover row appeared
(superseded by the persistent-attachment refinement below).
The native envelope and corner inset were enlarged to prevent shoulder clipping.

Visual evidence in design/qa/2026-11-16: attachment-right/left/top/bottom-detail.png
and the corresponding -v2.png full frames; attachment-open-v2.png;
attachment-narrow-bottom-v2.png; attachment-narrow-open-v2.png. Full views were
rendered at 1000 x 800 CSS pixels, DPR 2; the narrow view is 390 x 844, DPR 2.
The four detailed captures were opened together to compare the continuous joins
and edge tangents. Native-layout captures use a clearly synthetic preload fixture
and 508 x 408 viewport at DPR 1.5; they test layout clipping, not native input.

Real headless Chrome checks: all four edge layouts, reduced motion, narrow
bottom opening, Notes click, and six rapid hover/Escape reversals. The sampled
hover transition grew from 73px at 10ms to 409px at 292ms and 412px at 509ms;
the attachment faded out and returned cleanly after interruption. No browser
errors; narrow shell remains within the stage with no document overflow.
Node 22 type check and all 54 state/geometry tests pass. Production build and
shared-orb byte checks pass. Existing geometry cases now also assert that neither
shoulder is clipped by the native window. No additional test framework added.

The yellow screen border reported by the owner persisted after Jarvis closed
and disappeared after reboot. There is no capture API in the app. Microsoft
[documents the yellow system capture indicator](https://learn.microsoft.com/en-us/windows/apps/develop/media-authoring-processing/screen-capture);
the prior desktop capture tooling is the likely source, but the incident was not
reproduced. This pass used no Windows.Graphics.Capture session and closed its
isolated browser after checking. No global capture/privacy settings were changed.
Physical native-pointer and mixed-monitor acceptance remain unverified.

final result: passed

## Persistent attachment and spring reveal — 15 November 2026

Owner direction: keep the edge attachment through hover, let the row flow out
of the orb, and give the reveal purposeful acceleration and settling. The row
and collar now share one masked SVG fill/rim; the collar never fades. The orb's
side is anchored while shared MotionValues expand the surface. Source research
and chosen parameters are in [motion rationale](design/motion.md).

Actual Chrome inspection covered rest/hover/open on all four edges at 1000 x
800, with cropped top/bottom comparisons and a 390 x 844 compact view. The
attachment remains joined to the edge. The new native-layout fixture checks
508 x 408 bounds on every edge; it is synthetic preload state, not native input.
Rest-to-hover sampling measured zero orb movement on every edge, attachment
opacity 1 throughout, a 422.11 px peak toward the 412 px target, and settling
by approximately 515 ms. Six interrupted reveals returned cleanly to rest.
Keyboard focus, Tab/Enter selection, Escape and reduced motion passed. Narrow
opening stays within the stage without horizontal document overflow. No page
errors were recorded. Existing 54 tests, type/build and four orb comparisons pass.

Final evidence under design/qa/2026-11-16: attached-rest-v3.png,
attached-hover-v3.png, hover-top/bottom-detail-v3.png,
open-top/bottom-detail-v3.png, attached-narrow-v3.png, and
native-attached-hover-v3.png. The actual browser interaction is recorded in
attached-spring-reveal.webm. These use renderer capture only; no desktop
screen-capture session was started. The isolated test browser was closed.

The production Electron app was restarted with the built refinement. Native
launch is confirmed; physical pointer, mixed-DPI and monitor transitions retain
their earlier acceptance gaps. Owner review of the spring's feel remains next.
No actual window content or integrations were added.

final result: passed

## Individual option sequence — 15 November 2026

Replaced the 30 ms ripple with distinct 140 ms onsets after a 60 ms lead-in;
each 110 ms fade completes before the next option begins. Chrome frame sampling
measured approximately 67, 200, 333 and 483 ms starts, completing around 167,
300, 433 and 583 ms. The order runs from the orb outward on either side.
The attached row surface and width spring are unchanged.

Five interrupted reveals returned to rest without delayed reappearance. Early
keyboard focus made the focused option visible immediately and Enter opened its
shell. Reduced motion revealed every option without a stagger. A 390 x 844
bottom-edge opening has no document overflow; no browser page errors occurred.
Type/build and all 54 existing state/geometry tests pass. No new test framework
or desktop capture was used. The isolated browser was closed after checking.

Evidence: design/qa/2026-11-16/sequential-reveal-complete.png and the renderer
recording sequential-options.webm. Native production preview restarted; this
follow-up does not add physical monitor or native pointer verification.

final result: passed

## Per-option hover feedback — 15 November 2026

Inspected each icon's hover, settled and exit states in Chrome at 1000 x 800;
the compact icon-only header and click flow at 390 x 844. Notes draws an ink
stroke, Tasks reveals a check, and Chat/More animate their dots. Hover background
stays transparent; selected surfaces and keyboard outlines remain distinct.
Measured hover scale 1.12/y -1, press scale 0.95/y 1, and no running icon
animations after settling. Rapid crossing resets every icon without queued
motion. Keyboard focus triggers the treatment; Enter, section switching, More
and Escape remain usable. No page errors or narrow document overflow observed.

Preview reduced motion removes transforms and running animations. Changing the
system preference during the session initially exposed a stale JS preference
flag; direct CSS media-query rules now remove all new icon travel/animation
immediately. Rechecked Notes, Tasks and Chat with no transforms or running
animations. Existing 54 tests, type/build and shared-orb byte checks pass.

Evidence: design/qa/2026-11-16/action-hover-{notes,tasks,chat,more-options}.png,
action-hover-compact.png and action-hover-microinteractions.webm. Only renderer
capture was used; test browsers were closed. Native production preview restarted
for owner review. Physical native pointer and mixed-monitor acceptance remain
unverified; no view content or integrations were added.

final result: passed

## Translucent rail silhouette — 16 November 2026

Owner requested visible transparency and a less rounded, protruding silhouette.
The rail now paints 52px high inside the unchanged 64px header/hit area, with
a 14px free-end corner instead of the previous 32px capsule end. At rest it
returns to a circle; opening the shell restores a fuller panel. Attachment
shoulders extend 44px either side of the orb centre instead of 72px; placement
retains its existing clearance. Glass stops use 72–80% opacity; rim and shadow
are quieter. Text and icon opacity is unchanged.

Chrome inspection: all four edges, rest/hover, a contrasting striped background,
solid fallback, five rapid reversals, keyboard focus/Enter opening and 390 x 844
bottom opening. No horizontal overflow or page errors. Forty animation frames
returned finite contours from 64 to 412px width. Transparent native-layout PNG
samples measured alpha 197/255 and 200/255 inside the rail, and 0 outside; this
confirms renderer transparency, not desktop blur or physical compositor proof.

Evidence: design/qa/2026-11-16/glass-rail-{rest,right,left,top,bottom}.png,
glass-rail-background-check.png, glass-rail-narrow-open.png and glass-rail-alpha.png.
Type/build, 54 existing tests and shared-orb comparisons pass. Test browser closed;
no desktop capture used. Native production preview restarted for owner review.
Physical monitor/native pointer acceptance remains unverified.

final result: passed

## Recessed orb, straight row and default Chat — 16 November 2026

Owner refinements: more transparent glass, a smoother join, a partially recessed
resting orb, a row matching the full rim height, orb toggling and Chat opening
automatically below each fresh row reveal. This supersedes the 52px rail and
stationary orb in earlier evidence.

Chrome checks at 1000 x 800 measured exactly 32px inward orb movement on each
edge. Rest leaves about two thirds of the canvas visible. Stationary hover at
the extreme edge stays engaged through movement via the fixed edge target.
Six rapid reversals return to rest. All four native-layout fixture openings fit
inside 508 x 408; these are renderer fixtures, not native pointer/device proof.

Final straight-row captures were inspected on all edges. A white-background
check confirms readable header content with the local readability layer. Base
glass stops are 44–56% opaque; sampled PNG alpha including the readability and
shadow layers was 152/255 and 172/255, versus approximately 197–200/255 previously.
Solid glass remains opaque. The shared orb painter is unchanged.

Browser interaction checks: automatic Chat on all edges; orb click closes and
stays closed with the pointer inside the edge; a subsequent click opens; a new
hover after Notes defaults to Chat; early Notes selection takes priority; More
and leaving before default opening cancel it; closing the panel does not reopen
it. Focus opens, Enter closes, and the sequential reveal remains intact. The
body unfolds below the row with clipped downward content motion. At 390 x 844,
bottom opening remains within the stage with no document overflow. No page
errors were recorded. Live OS reduced-motion changes now update both renderer
state and CSS, so all new delays and travel are removed.

Build/type checks, all 60 state/geometry tests and four shared-orb comparisons
pass. The added checks cover visible rest geometry, fresh Chat default, explicit
selection priority, cancellation, panel dismissal and orb press intent. Test
browsers were closed; no desktop capture was used. Native production preview
restarted; physical pointer and mixed-monitor acceptance remain unverified.

Final evidence in design/qa/2026-11-16: peek-rest-{right,left,top,bottom}.png,
straight-row-{right,left,top,bottom}.png, straight-row-open.png,
peek-bright-check.png, peek-native-alpha.png, auto-chat-narrow.png and
orb-toggle-auto-chat.webm. Notes/Tasks/Chat content and integrations remain
deferred; all opened bodies are clearly labelled preview shells.

final result: passed

## Centered orb, persistent opening and border trace — 16 November 2026

Owner correction: place the orb inside the center of the header on all four edges, splitting Notes/Tasks and Chat/More around it. Keep revealed UI visible across outside interaction. This supersedes the earlier stacked top/bottom row, end-mounted orb and automatic pointer/blur dismissal. Chat remains a labelled empty preview.

Inspected actual Chrome rendering at 1000 x 800 and 390 x 844: rest/reveal/open on all edges, bottom-up opening, section choice, More, orb close/reopen, keyboard opening/dismissal, compact labels, and reduced motion. Leaving before the Chat timer fires still opens Chat; clicking outside leaves the widget open. No page errors or narrow-page overflow were observed.

Twelve native-layout renderer fixtures cover all four edges at ratios 0, 0.5 and 1 on a negative-coordinate monitor model. All panels fit the 508 x 408 envelope. The orb and row centers coincide; controls remain on their respective sides, with a minimum 48px width. These fixtures do not establish physical native pointer, z-order or mixed-DPI behavior. Electron source retains alwaysOnTop and no longer sends dismissal on blur; physical focus-loss behavior still needs owner acceptance.

Frame sampling confirms a vertical lead-in at top/bottom, spring width settling, individual option entrances and a border dash length progressing to 1 and stopping. The reduced-motion outline is complete immediately. Shared orb artwork is unchanged. The finite outline is a neutral structural border, not a single-edge accent. Header controls preserve accessible names, focus feedback and the existing disabled future destinations.

Evidence: design/qa/2026-11-16/centered-{left,right,top,bottom}-open.png, centered-native-*.png, centered-bottom-narrow-menu.png, centered-interactions.json, centered-native-checks.json, centered-motion-samples.json and [actual browser recording](design/qa/2026-11-16/centered-orb-motion.webm). Earlier vertical-* captures document the superseded intermediate layout.

Build/type checks, 61 state/geometry tests and four shared-orb byte comparisons pass. No desktop capture was used. Native production launch and physical owner review are separate from browser validation.

final result: passed for the checked renderer states; physical-device acceptance pending.

Production preview launched successfully after the final build (Electron process observed). Test Chrome was closed; physical interaction remains for owner review.

## Detached orange frame — 16 November 2026

Removed the selected Chat tile and inner panel outline. Inspected the full detached frame in the live browser: four edge openings, top/bottom layouts, closed perimeter behind the orb, transparent selected Chat button, and reduced motion. Normal-motion samples progressed from 0 to 180 degrees per front and remained complete after about 1.4 seconds, including the initial detachment delay. Both fronts share one progress value and meet opposite the header. No desktop/window capture was used.

Build/type checks pass. Evidence: design/qa/2026-11-16/detached-orange-widget.jpg. Physical native pointer and mixed-DPI behavior remain unverified. Earlier records showing a persistent attachment or content-only border are superseded.

## Mini bar mode — 16 November 2026

Added two working settings choices, Orb only and Mini bar, replacing the disabled future destinations. The selected choice has a checkmark and radio semantics. Mini retains the 64px header, never schedules automatic Chat, and returns to the bar after explicit view dismissal. It uses the existing transparent controls, detached orange frame, spring transitions and reduced-motion handling.

Inspected the live browser at 1280 × 720: pointer and keyboard selection, arrow-key menu navigation, reload persistence, explicit Notes opening/closing, repeated Escape, all four dock directions and menu placement. Browser pointer dragging kept the bar visible at header height while snapping to each edge. Orb only still defaults to Chat after a fresh hover reveal. Switching from an open panel to Mini settled at header height. At 390 × 844, DOM measurements confirmed the compact bar and mode menu stayed inside the stage; the narrow screenshot API failed, so no narrow visual capture is claimed. The viewport was restored afterward.

All 65 state/geometry tests and build/type checks pass. Screenshot: [Mini mode menu](design/qa/2026-11-16/mini-mode-menu.jpg). No desktop/window capture was used. Physical native pointer, multiple-monitor and mixed-DPI acceptance remain pending; browser preference persistence does not establish native app relaunch persistence.

## Chat, collapsed replies and full app — 16 November 2026

The owner expanded the slice to Chat UI and later corrected header placement, footer copy, open dragging and Windows title-bar controls. Typed input, sample replies, editable sample dictation and voice now use one local conversation. Explicitly simulated voice has no microphone or playback. The voice state moves the existing orb into the body; inspection confirmed one canvas, not a duplicate orb. Window actions live in the shared header, and the requested Chat footer is removed.

Browser inspection at 1280 × 720 and 390 × 844 covered Chat/full layouts, compact target alignment, no horizontal overflow, typed draft continuity through expansion/return, dictation cancel/accept, voice pause/end, cancellation of a pending reply and collapsed feedback. Dragged open Chat to all four edges with its draft intact. Busy text exposed the running `state-shimmer` animation; reduced-motion layout and static feedback were checked separately. Browser full-view maximize/restore and Help/About work. Native Edit is intentionally unavailable in the browser, with an explanatory tooltip.

Validation: all 73 state/geometry tests, TypeScript/Vite build and shared-orb byte comparisons pass. Geometry covers expanded Chat, collapsed bubbles and full-window bounds on narrow and negative-coordinate monitor fixtures. The native build launches and its new Chat/header controls were read through Windows accessibility. Native pointer actions lacked capture geometry, so native caption controls, resize, title-bar drag and mixed-DPI/multi-monitor behavior are not claimed verified. No desktop/window capture was started. Actual feature content remains deferred for Notes/Tasks, and no service integration was added.

## Composer and chrome refinements — 16 November 2026

The shared widget/full composer follows the supplied iOS control order. Browser measurements confirmed equal empty height (about 101px), matching insets and fixed 44px control positions. Voice becomes Send on typed input and Stop while working. Dictation remains in the same field. Plus-menu future actions are visibly disabled. Hover/focus checks showed transparent backgrounds and the header's icon lift/scale; keyboard focus stays outlined. Reduced motion removes movement without adding a tile. Header icon buttons, including all three caption controls, now use this same rule.

Inspected full and widget layouts at 1280 × 720 and 390 × 844 with no horizontal overflow. The orb asset loads in the title bar. The orange perimeter is 0.65px wide, rises to 0.55 opacity during its finite sweep and fades to zero; sampled a section change and the settled/reduced states. A single horizontal MotionValue also corrected stale left/right positioning when switching dock edges. All four dock layouts fit their stage.

Evidence: [widget composer](design/qa/2026-11-16/chat-composer-widget.jpg), [full view](design/qa/2026-11-16/full-chat-windows-header.jpg), and [existing native icon artwork](design/qa/2026-11-16/app-icon.png). The icon images are unchanged copies of existing web assets. Native taskbar appearance was not captured.

Final validation: 77 tests, TypeScript/Vite build, main/preload syntax checks and four shared-orb comparisons pass. Four new tests cover persisted placement round trips/replacement, corrupt/oversized data, invalid writes and disconnected monitors. The native preview was restarted. The user stopped Computer Use with Escape during the final reply/native inspection; no further computer interaction was attempted. Native close/relaunch placement, caption controls and mixed-DPI behavior remain for physical verification. No desktop/window capture was started.

## User bubbles and full-window correction — 16 November 2026

Inspected actual widget/full Chat after replacing the 10% orange user-message fill with neutral `rgb(18 25 33 / 78%)`, a 1px orange outline at 72%, and the standard text color. Solid-glass mode was verified as opaque `rgb(17 25 35)`. The shared bubble remained right-aligned in both views. Screenshots: [widget user bubble](design/qa/2026-11-16/user-message-outline.jpg) and [edge-to-edge full view](design/qa/2026-11-16/full-view-edge-to-edge.jpg).

The full surface computes to zero inset, border and radius, filling its preview container. Two title-bar double-clicks changed the browser caption from Maximize to Restore and back. Native full mode now explicitly enables maximizing and keeps interaction on regardless of widget hit-test messages; the native title bar retains OS drag/double-click handling. TypeScript/Vite build and Electron main syntax checks pass. The native build was restarted and read through accessibility. Native input inspection stopped when user activity was detected, so physical Windows double-click/resize behavior is not claimed verified. No desktop/window capture was used.

## Individual collapsed replies — 16 November 2026

The outer reply container is transparent. Up to three 48px message rows, 6px gaps and 44px controls occupy 206px, within the existing 210px allocation. Each message uses dark translucent glass and yellow two-line text; rows open Chat. Later pending work shows in the footer without dropping existing replies. Full message history is retained.

Browser checks created five sample replies through the composer, confirmed the latest three in chronological order and observed row movement before it settled to no transform. The fourth/fifth replies removed only the oldest visible preview. Bottom anchoring stayed in bounds. A 390px viewport with reduced motion measured three rows at approximately 206px and a transparent outer container within its stage; the narrow screenshot API failed, so only those narrow DOM checks are claimed. The desktop viewport was restored. Evidence: [individual reply rows](design/qa/2026-11-16/orb-reply-rows.jpg).

All 79 tests and TypeScript/Vite build pass. New cases verify bounded history while pending, retention of older full messages and the first status row becoming its completed reply. Vite emits a non-blocking advisory for the approximately 500.45kB main chunk. The native build was restarted; no desktop capture was used.

## Lighter glass and border resizing — 16 November 2026

Composer and user-message backgrounds now share `rgb(26 38 49 / 32%)`, replacing their separate 68%/78% dark fills. The message keeps its 1px orange outline. Inspected the rendered widget and full Chat; both use the shared fill. No hover background or permanent orange widget border was added.

An isolated Chromium browser exercised free-edge/corner drags on all four docks, immediate size updates, keyboard steps, Escape cancellation, draft retention, collapse/reopen and reload persistence. A shrinking side panel initially moved its header; normalizing the resize anchor fixed that reproduced issue. The compact 360 × 320 widget kept its composer usable. A 390 × 844 reduced-motion viewport had no horizontal overflow and retained visible messages and controls. No browser runtime errors were recorded. Evidence: [lighter Chat](design/qa/2026-11-16/lighter-chat-resizable.png), [minimum size](design/qa/2026-11-16/resized-widget-minimum.png), [narrow reduced motion](design/qa/2026-11-16/resize-narrow-reduced.png).

All 85 tests pass under the cached Node 22 runtime, including persisted size compatibility, dimension bounds, offset-monitor envelopes and fixed-header shrinking. Its TypeScript process stalled and was stopped; the complete type/build check was rerun with the host Node 24 runtime. Native physical pointer resizing and mixed-DPI behavior remain unverified. Browser screenshots do not start desktop capture.

The host type/Vite build, Electron syntax checks, four shared-orb comparisons and whitespace check pass. Vite retains its non-blocking large-chunk advisory (504.01kB). The rebuilt native app was launched for owner review.

## Reply preview expiry — 17 November 2026

Completed previews now have five seconds of reading time, followed by a 240ms fade. Busy feedback remains until completion. Pointer hover and keyboard focus pause the remaining time, and expiry only sets the turn's dismissal flag.

Isolated Chromium checks confirmed the stack was still visible four seconds after completion, then disappeared automatically; both original replies remained in Chat. Hovering for 5.3 seconds and then focusing for another 5.3 seconds kept the stack visible; leaving resumed the remaining countdown. Manual dismissal stayed dismissed through completion, a newer turn appeared, and reduced motion expired without a transition. No browser runtime errors were recorded. All 86 tests and the host type/Vite build pass; the existing large-chunk advisory remains. No native desktop capture was used.

## Charcoal mix and native caption correction — 17 November 2026

Browser inspection confirmed charcoal title bar/sidebar, blue-black full Chat, quieter blue-grey widget/composer fills, neutral menus, unchanged alpha and orange outlines. The icon hover stayed transparent; solid fallback stayed opaque. The 390px reduced-motion layout had no horizontal overflow or runtime errors. Evidence: [full palette](design/qa/2026-11-17-mixed-full-app.png) and [widget palette](design/qa/2026-11-17-mixed-widget.png).

An isolated Electron instance reproduced the native defect: `maximize()` filled the work area while `isMaximized()` stayed false and `unmaximize()` retained those bounds. After the correction, sending the Windows caption double-click message to that instance changed its icon and bounds to the exact 1653 × 1071 work area, then restored the previous `(267, 126, 1122, 822)` bounds on the same BrowserWindow ID. Two additional square-button cycles preserved those exact bounds and an unsent draft; returning to the widget from maximized mode worked. The test used a separate temporary profile and no screen capture. This verifies the native message path, not physical mouse generation or multiple monitors.

All 91 tests pass under Node 22; host type/Vite build, Electron syntax checks and shared-orb byte comparisons pass. The existing large-chunk advisory remains. The Windows API used for the caption hook is documented in [Electron BrowserWindow](https://www.electronjs.org/docs/latest/api/browser-window#winhookwindowmessagemessage-callback-windows); [Electron issue 32502](https://github.com/electron/electron/issues/32502) describes the transparent-caption symptom. Current native observations, rather than the old issue alone, determined the fix.
