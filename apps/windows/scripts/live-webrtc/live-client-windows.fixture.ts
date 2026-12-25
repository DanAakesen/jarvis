/* eslint-disable @typescript-eslint/no-explicit-any */
// The Windows CLIENT of the optional Live call, against the authenticated host. Copied by scripts/check-live-webrtc.mjs --client into a throwaway export
// of the backend at cb339f209 (the tree of origin/main 0189047f0, which carries the broker, the typed lookup and the press binding itself), at 1247e32a5 (which also takes the Windows origin but does not say so), at b871710ab (which says so in its entry frame: `windowsContext: true`) or at d6ba0e83d (which also lets Dan take the shared tab back: `windowsUnshare: true`) as src/voice/live-client-windows.test.ts, next to the host's own unmodified live-entry.test.ts and a copy of apps/windows/{electron,shared}.
// It never runs from this folder and is not part of any build. It needs no Chromium: the media is a fake peer and nothing is captured, recorded or heard.
//
// Task: Dan enters and ends ONE authenticated optional Live call from Windows, can stop it at once, switch between Voice providers, and never loses an uncertain
// correction, even when he repeats it. This file drives the REAL Windows client (electron/live-transport.mjs over electron/voice-transport.mjs's socket, and
// electron/live-trial.mjs) against the REAL host at /voice/live: the real Fastify app, the real Voice authentication (owner session token, Windows scope), the
// real broker and typed module, the shared press rules of storage (b39e68d24 saveVoicePress: owner, original conversation, kind voice, id and one hash) and the
// reference rules of c74e7717c live-entry-client.testkit.ts (which the host's own test uses as its device). The host harness is the host test's own
// (cut from live-entry.test.ts by the runner, not copied here), so nothing it proves is repeated: this file adds only what the Windows client does with it.
//
// REAL: the host, its authentication, grant, epochs, broker and typed press path over a loopback WebSocket; the host's device-stop port (the stop link of a stamped
// work turn, whose report the host turns into the `work.effect` frame under the call's ORIGINAL epoch); the Windows transport, its wire module and motion ledger, its
// socket (the Electron main process's global WebSocket, with the Windows scope header and the two subprotocols) and the trial composition; the strict @jarvis/contracts
// schemas of every typed frame in both directions; the shared decoder of the Windows wire (shared/live-wire.mjs, strict, nothing repaired). For the last describe: the
// app's own registerOwnerService (its session file, owner key, microphone intent and sign-out), registerLiveTrial (electron/live-trial-main.mjs) and the real preload.cjs
// and live-trial-preload.cjs, joined by an IPC bus; the real handlers decide who may call what and which owner a History page belongs to.
// SIMULATED, and labelled where it is used: the owner (a fixed Windows session token and owner id; a second account is an owner-port override, not an MSAL sign-in), the
// media (a fake peer: an offer with a made-up SDP, no ICE, no DTLS), the device that would report the stop (the test calls the host's stop link itself), the Foundry service
// (the host test's loopback fake), the in-memory conversation store (the shared receipt rules, not SQL), the work turn (a held run), Realtime (a spy), History (a page
// projected from the store in the shape of the storage binding of a04ce632a; the store keeps no source turn, so a press is projected with its own message id as its
// source turn; the app's History reader (a direct authenticated GET of the newest 100 rows, in owner-service.mjs) is the real code but its ROUTE is the fixture's own page: the shape is proven here and no live History call is), the Electron IPC bus and `electron` module (a fake: no window, no
// Chromium), the workspace feed (a stub), the network beyond loopback (answered 204 and recorded), the clock (manual: no timer fires unless moved), and the socket loss
// (the rig closes the real socket with a legal code, a clean close, not a TCP reset). Frames the rig injects or forges are marked as such. A physical Stop is never
// proven here: a receipt is the device's report, relayed by the host, and the client only decides what it may believe.
//
// Three kinds of evidence stay apart and none is promoted: STORAGE (a saved message on the host), INJECTION (the host asked Foundry to append the stored answer)
// and HEARING (nothing: no frame on this wire says anything was spoken or heard). `ready`, a save, a receipt, silence or an injection never sets typedReachedLive or playback.
//
// The typed-lookup describes (LIVE_CLIENT_LOOKUPS=1, set by the runner for every `--client` run, since the pinned host cb339f209 carries the broker itself) are against the REAL host: a typed press announced as `typed_<messageId>` with no delegation id, queued or running beside provider work and audio, stopped by
// name through the original epoch and call id, listed again after a real reconnect, a real `failed` lookup (the host's executor threw), and a separate `all_work` that stops every lookup of
// the grant next to the provider work, once. The executor of a frame is its delegation id (none: a lookup), never the `typed_` prefix, so a provider call and a lookup that share an epoch and
// call id are two pieces of work that share nothing: a named stop that cannot tell them apart is refused, and `all_work` returns one receipt line for EACH. SIMULATED there: the frames the
// rig injects to prove rejection (a missing or mixed delegation, a stale grant or epoch, a duplicate finish), a timeout (the host's `failed` finish plus its one `reply.unavailable`), a
// late or forged stop receipt, and the held run's late answer. A stop receipt is the host's word: it never proves that anything ran, stopped on a device or replied, `answered` is the
// executor's success and never delivery or speech, and storage or queueing never proves execution. What a window can SEE of a failure is `live.notice` (one per typed message).
// A lookup whose `work.finished` was dropped leaves the running list as OUTCOME UNKNOWN on exactly two words of the host: a pending, correlated `nothing_running` for the Stop of
// that lookup alone, or a complete `session.resumed` list that no longer names an older one (both are the host's own frames here; the dropped finish is the rig's). Never a bulk stop,
// a stale or unmatched result, `unknown_work`, a timeout, a lost socket or provider motion; a later exact finish refines it once. A `reply.unavailable{reason:'ambiguous'}` (injected: the
// broker's emission is not in the pinned revisions) keeps its reason, is forwarded once per accepted press and on that press's own id, also after a newer press was accepted.
// A press the History page does not show is asked for by its own id (shared/submission-lookup.mjs, imported unchanged from f83ef4b82) through the chain's fixture route, and only a
// found press settles it; the lookup is never sent for a History conflict, and the owner and the epoch are re-checked after the read.
// A saved press whose reply the host called ambiguous is asked for by the same route with ONLY ids (the voice submission UUID, the call's decimal conversation id and the press's own message id as
// the root, never a delegation id or a word) after the notice and on every later settle; only a stored answer (`answerMessageId`) of that press, in that conversation and with that root is
// handed to the page, once, as ids alone; a differing root or conversation, no answer, an answer that names the press, a refusal or another account leaves the notice standing. Located is storage, never execution.
// The last describes put the shared Voice controller (shared/live-voice.mjs, the code the page runs through src/chat/useLiveTrialVoice.ts) on that same preload and bus: it enters
// Live from Voice with a fake microphone and the REAL peer module over a fake RTCPeerConnection, makes one offer, takes one answer, replays nothing (a held offer past the 30 s peer
// bound is never posted late), refuses a second start while a call runs, shows `live.notice{failed}` as ONE brief notice (a REAL `failed` lookup from the host's executor) and nothing
// for a deliberate stop, a stopped or abandoned lookup or another notice kind, keeps a late receipt on its original message id, settles a lost press from History without resending,
// and hands a host without Live to Realtime (its socket is SIMULATED: recorded, never opened). UNVERIFIED here: the real RTCPeerConnection, getUserMedia and audio playback in
// Chromium, the React hook and usePreviewChat glue (type-checked only), and the rendered Stop controls (src/chat/LiveControls.tsx in ChatView and VoiceBar: type-checked only, never rendered).
// The controller also keeps the work list those controls draw (`liveWork`, `liveNote`, `liveCall`), proven here on a stub of `jarvisLive` and once over the real host: a line is a lookup (named by its call id) or provider work
// (named by its delegation id) the call announced; a stop may name one line only when nothing else running shares that name, else it is refused on the page and nothing is sent; a stop answer is a NOTE in the host's own words
// ("Stop sent", "never started", "found nothing running") and never removes a line: only the host's finish, or its `nothing_running` for that one lookup (outcome unknown, no more Stop), does; a device report is its own
// line and `moved` is not one; the note clears after 10 s; an answer after the call ended draws nothing; and a mute is read back from the microphone's tracks.
// The microphone is the ONLY mute of a Live call. Muting it disables Dan's outgoing track on this device and nothing else: Jarvis's sound keeps playing, a typed Send still reaches the same call as one
// `jarvis.voice.input_text` frame (the controller never reads the mute), and no cancel, stop or interrupt frame is sent, so typing neither silences Jarvis nor stops running work. What the host does with the typed
// text is its own: it is SAVED, then answered as one Jarvis turn whose answer is STORED and handed to the same session as `session.commentary.append` (accepted for injection, never "heard"); Dan's own text is
// never appended, so it is not read aloud. That the live model SPEAKS the appended answer is the host's unverified assumption (W13): this rig sees the frame at the fake Foundry, never audio.
// The shared tab (the last describes): Dan can refer to the browser tab he explicitly shared in a Live call without losing the conversation, and can stop sharing it without losing the call. The FIRST offer may carry `windowsOrigin {sessionId, surface, tabId?}` and
// `windowsTabGrant`, and only when the host's own entry frame said it takes the origin (`windowsContext: true`, b871710ab) AND lets Dan take the tab back (`windowsUnshare: true`, d6ba0e83d; the runner sets LIVE_CLIENT_CONTEXT=1 and LIVE_CLIENT_UNSHARE=1 for those hosts only)
// AND Dan shared a tab for this press. A video share (`screen` included) is no grant of the browser and never names a tab on its own. A press that shared nothing names at most where Dan is (`windowsOrigin`, never a grant), and only to a host that says `windowsContext`, so Live can move the app; an unshared origin the host denies is offered once more without it, and the result says `windows: "unavailable"`. Everything else is exactly `{type, sdp}` (plus `share` on a video offer): a share on a host that did not advertise that is an ordinary call that says
// `sharing: "unavailable"` (cb339f209 ends the call for any extra key, LIVE_CLIENT_STRICT=1; 1247e32a5 takes the fields but never says so; b871710ab takes the origin but cannot end the share, so a grant is never given to it). The grant is the browser panel's own for Dan's
// Share, fresh per call (releasing it mints the tab's next), released once at every exit of the call. A reconnect repeats the same context or names none and never another (refused before the wire); a shared context the host cannot verify is its own `denied`
// (`windows_context_unavailable`), never retried without it.
// Stopping the share: the panel's own Share off (or closing the tab) is heard by the app (`onShareChange`, wired to owner-service `voiceContextChanged`), the local access ends in that same turn, and only then `jarvis.live.windows.unshare {requestId}` is sent once;
// `jarvis.live.windows.unshared {requestId, status: 'ended' | 'none'}` is believed only for that request, and the call goes on. No answer, a lost socket or the host's 1011 ends the call visibly (`unshare_failed`); nothing is resent. A share is not started again
// in the same call, and a reconnect never names the ended grant.
// REAL against d6ba0e83d: its entry flags, verification against its own workspace broker, binding, spoken origin on the work it dispatches, revocation with the call, the unshare request, its confirmation of the revocation and its 1011 refusal; and, for the browser panel,
// the app's own registerPanelBrowser (a real tab model with its grants and its share and close paths, over a fake WebView2 helper), registerOwnerService, registerLiveTrial and both preloads, joined by the IPC bus. SIMULATED: the helper process, the workspace feed's answers behind
// main (a stub that applies the feed's own two rules over the real panel), Dan's spoken words (the host test's own `voiceAsk`, a synthetic transcript), Dan's click (the real preload's `panelBrowser(tab, "share", false)`) and an older host (the entry frame with a flag removed, on
// the host under test). Never proven here: Electron's own main process, a real WebView2 helper, the real workspace feed, a real Windows app or Chromium tab.
// Continuous video (the merged host 2b0cd93e3, the last describes; skipped on a host whose entry frame lists no `shares`): the entry advertises `shares: ["camera","screen"]`, and only then may an OFFER with an active video section carry `share` (exactly when it has one, the same source as the
// feed Dan selected before pressing Live). Sharing starts at `ready`. Stop ends the actual capture track on this PC FIRST and only then sends `jarvis.live.share {source, state:'stopped'}`: the host cannot end the capture (it changes only what the host knows, never the provider's view of the track), stops no work and keeps the call and the tab's grant;
// `started` in the same epoch resumes it; `live.share.revoke` stops capture, is answered with `stopped` and never with `started`, and only a NEW call (a fresh offer) shares again. A legacy host (no `shares`) gets the audio-only offer and Dan is told so. A video share is no grant of the
// browser: a tab is named only by a host that advertised `windowsContext` and `windowsUnshare`, and the merged host advertises no `windowsUnshare`. REAL on 2b0cd93e3: the host's own entry, offer and video negotiation checks and its refusal of `started` for a source it did not permit (with its own revoke frame).
// SIMULATED: the fake peer and synthetic tracks (no capture, ICE or DTLS), and the revoke frame in the revoke case (the host has no caller for `revokeShare`). Whether the model perceives the video is Foundry's and never proven here.
// Video chosen mid-call (backend 0bd7fdf63, on main as 515948461, and its earlier candidate 5a0e48aaa; the second to last describe; runs only against a host whose entry advertises `reserveVideo`, the runner sets LIVE_CLIENT_RESERVE=1 for it): the client asks for the reservation (`reserveVideo: true` on the offer, with a send-only video section that
// carries NO track, beside any `share`) only when the entry advertised it, and never otherwise. `ready.video` only says that section was negotiated: it is no share, so nothing is captured, stopped or announced for it. The host then takes `started` for either source on a call whose video it negotiated; the device announces `started` FIRST and attaches the capture only after the host applied it,
// Stop ends the capture track FIRST, detaches it and only then sends `stopped` (the call stays, whatever the host answers), and the other source is chosen next. On a reserve host the existing assertions about the offer carry `reserveVideo: true`, and the tests that prove the unreserved call run on a bent entry that leaves the key out. REAL: the host's reservation, `started`, refusal and revoke.
// SIMULATED: the fake peer (an unused send-only section and `replaceTrack` are not proven to be accepted by a real Foundry call).
// A call about one Home message (backend a3931ce29, on main as 87c538ea4; runs only against a host whose entry advertises `homeBriefingVersion: 1`, the runner sets LIVE_CLIENT_BRIEFING=1 for it): Voice from Home's Talk about this names the card Dan has open, `{id, revision}`, as `homeBriefingRef` on the FIRST offer
// and only when the entry said `homeBriefingVersion: 1`; a host that did not say so is never sent it (the press is refused before any offer, `briefing_capability`, on every host), and no press about no message carries the key. The host resolves that exact id and revision before anything is created: `stale_briefing` and `briefing_unavailable` end the
// press with nothing started, no second offer and no plain call in its place (Dan presses again, from Home). Once bound, the client never repeats or changes the ref. The host's first-ask words, `jarvis.voice.home_briefing` `stale` or `unavailable`, reach the page once each as the notice on a call that stays open; `bound` is never shown, and the card's own words never reach a window.
// REAL on 87c538ea4: the host's entry flag, its resolve of the ref with the exact id and revision, its refusals, its bind and its log. SIMULATED: Home (a fake that holds one card and records every ref it is asked about) and the host's first-ask frames, which the harness cut does not export and the test injects exactly as the host writes them (the host's own unmodified live-entry.test.ts covers its emission).
import { voiceInputTextReadySchema, voiceInputTextReceiptSchema, voiceInputTextSchema, voiceReplyUnavailableSchema } from '@jarvis/contracts';
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { until } from './live-foundry-fake.testkit.js';
import { PROPOSED_LIVE_BOUNDS } from './live-webrtc.js';
import { cleanups, enter, manualClock, offerSdp, ownerId, quiet, startHarness, TYPED, typedId, windowsToken } from './live-entry-harness.test.js';
// @ts-expect-error The Windows modules are plain ESM JavaScript.
import { createLiveTransport, liveRefusals } from '../../../windows/electron/live-transport.mjs';
// @ts-expect-error The Windows modules are plain ESM JavaScript.
import { createLiveTrial } from '../../../windows/electron/live-trial.mjs';
// @ts-expect-error The Windows modules are plain ESM JavaScript.
import { connectVoiceWebSocket } from '../../../windows/electron/voice-transport.mjs';
// @ts-expect-error The Windows modules are plain ESM JavaScript.
import { lateReceiptType, receiptType, receiptWaitMs, refusals, rejectionText } from '../../../windows/shared/voice-text-wire.mjs';
// @ts-expect-error The Windows modules are plain ESM JavaScript.
import { createLivePeer, createLiveVoice, liveMessages, liveStopMessages } from '../../../windows/shared/live-voice.mjs';
// @ts-expect-error The Windows modules are plain ESM JavaScript.
import { briefingNoticeType, contextKey, offerContext, offerFrame } from '../../../windows/shared/live-wire.mjs';
// @ts-expect-error The Windows modules are plain ESM JavaScript.
import { briefingCallRefusals } from '../../../windows/shared/home-briefing-wire.mjs';
// @ts-expect-error The Windows modules are plain ESM JavaScript.
import { createTypedComposer } from '../../../windows/scripts/live-webrtc/live-typed-path.mjs';
// @ts-expect-error The Windows modules are plain ESM JavaScript.
import { registerOwnerService } from '../../../windows/electron/owner-service.mjs';
// @ts-expect-error The Windows modules are plain ESM JavaScript.
import { registerLiveTrial, trialRefusals } from '../../../windows/electron/live-trial-main.mjs';
// @ts-expect-error The Windows modules are plain ESM JavaScript.
import { lineDecoder, startBrowserHost } from '../../../windows/electron/browser-host.mjs';
// @ts-expect-error The Windows modules are plain ESM JavaScript.
import { registerPanelBrowser } from '../../../windows/electron/panel-browser.mjs';

// The Electron main process is not in the export: `electron` is a fake with the one IPC bus, so the REAL owner service, the REAL trial entry and the REAL preloads
// (preload.cjs and live-trial-preload.cjs, run as sandboxed preloads against a fake `require('electron')`) talk to each other as they do in the app. The workspace
// feed is a stub (it is the workspace connection, not a Live subject): it only lets the composer's microphone intent through.
const ipc = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  listeners: new Map<string, (event: unknown, ...args: unknown[]) => void>(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (event: unknown, ...args: unknown[]) => unknown) => { ipc.handlers.set(name, fn); }, on: (name: string, fn: (event: unknown, ...args: unknown[]) => void) => { ipc.listeners.set(name, fn); }, removeHandler() {} },
  net: { isOnline: () => true },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (text: string) => Buffer.from(text), decryptString: (bytes: Uint8Array) => Buffer.from(bytes).toString() },
  desktopCapturer: {},
  dialog: {},
}));
// The Windows context of a press (the Windows origin tests at the end): `capture` is what the composer's press captures, and `resolve`, `grant` and `pruned` are the feed's own answers for the Live origin.
// SIMULATED: the feed's real rules (lease, snapshot, the workspace's voice-tab flag, the shared tab's own grant) belong to the Realtime path and are not proven again here.
const feedStub = vi.hoisted(() => ({
  capture: { lease: 'lease-1', surface: 'desktop' } as Record<string, unknown>,
  resolve: undefined as undefined | ((captured: unknown) => unknown),
  grant: undefined as undefined | ((captured: unknown) => unknown),
  pruned: 0,
}));
vi.mock('../../../windows/electron/workspace-feed.mjs', () => ({
  workspaceFeed: () => new Proxy({
    captureOrigin: () => ({ ...feedStub.capture }),
    resolveOrigin: async (captured: unknown) => feedStub.resolve?.(captured),
    liveGrant: (captured: unknown) => feedStub.grant?.(captured),
    pruneStops: () => { feedStub.pruned += 1; },
  } as Record<string | symbol, unknown>, { get: (feed, key) => (key in feed ? feed[key] : () => undefined) }),
}));

type Frame = Record<string, unknown>;
const TEST_MS = 30_000;
// What the host under test says in its entry frame, set by the runner from the pinned oracle: `hostAdvertises` is `windowsContext: true` (b871710ab), `hostUnshare` is `windowsUnshare: true` (d6ba0e83d); a share is named only when BOTH are said (`hostShares`).
// `hostStrict` is a host that ENDS a call for an offer key it does not know (cb339f209).
const hostAdvertises = process.env.LIVE_CLIENT_CONTEXT === '1';
const hostUnshare = process.env.LIVE_CLIENT_UNSHARE === '1';
const hostShares = hostAdvertises && hostUnshare;
const hostStrict = process.env.LIVE_CLIENT_STRICT === '1';
// `hostFollows` is a host that advertises `windowsContextUpdates: true` and takes `jarvis.live.windows.context` during a call.
const hostFollows = process.env.LIVE_CLIENT_FOLLOW === '1';
// `hostHolds` is a host that puts `held()` on every spoken origin (357058864); the hosts before it hand over no such key. `holds(valid)` is what `origin.held?.()` must answer now.
const hostHolds = process.env.LIVE_CLIENT_HELD === '1';
const heldKey = hostHolds ? { held: expect.any(Function) } : {};
const holds = (valid: boolean) => (hostHolds ? valid : undefined);
// `hostVideo` is `shares: ['camera', 'screen']` in the entry frame (the merged host 2b0cd93e3): an offer may declare what Dan shares. The hosts before it say nothing, and a client that declared a share to one would send a key it never read.
const hostVideo = process.env.LIVE_CLIENT_SHARES === '1';
const hostShareKinds = hostVideo ? ['camera', 'screen'] : undefined;
// `hostReserve` is `reserveVideo: true` in the entry frame (backend 0bd7fdf63, on main as 515948461; also 5a0e48aaa): the offer may reserve its video section and Dan may choose camera or screen after the call began. Only a host that says so is ever sent the key.
const hostReserve = process.env.LIVE_CLIENT_RESERVE === '1';
const reserveKey = hostReserve ? { reserveVideo: true as const } : {};
// `hostBriefing` is a host that takes the Home briefing a first offer names (backend a3931ce29, on main as 87c538ea4): its entry frame says `homeBriefingVersion: 1` only when the host can read Home, and only to such a host is a `homeBriefingRef` ever sent.
const hostBriefing = process.env.LIVE_CLIENT_BRIEFING === '1';
// How long a host waits for a new offer after it lost a session before it ends the call (#2720). A host without it keeps such a call open.
const reofferMs = (PROPOSED_LIVE_BOUNDS as { reofferMs?: number }).reofferMs;
const id = (n: number) => typedId(500 + n);
const BAD_SDP = 'v=0\r\no=- 9 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';

// The rig between the Windows transport and the host: it hands the transport a real WebSocket (connectVoiceWebSocket, as main does), records every frame in both
// directions, and can drop one inbound frame type, inject a frame as if the host sent it, forge a frame as if a hostile renderer wrote it, or close the socket.
// `hostEntry` bends the one entry frame the host sends: SIMULATED, a flag set to `undefined` is an older host that does not advertise it and one set to `true` a host that says it does.
type HostEntry = { windowsContext?: unknown; windowsUnshare?: unknown; windowsContextUpdates?: unknown; shares?: unknown; reserveVideo?: unknown; homeBriefingVersion?: unknown };
function makeTap(port: number, hostEntry?: HostEntry) {
  const sent: Frame[] = [];
  const received: Frame[] = [];
  const injected: Frame[] = [];
  const order: string[] = [];
  const connects: Array<{ url: string; protocols: string[]; headers: Record<string, string> }> = [];
  const sockets: Array<{ real: any; dark?: boolean; listeners: Array<(event: { data: unknown }) => void> }> = [];
  let dropping: string | undefined;
  let bending: { type: string; changes: Frame } | undefined;
  let lost = 0;
  const parse = (data: unknown) => JSON.parse(String(data)) as Frame;
  const last = () => sockets.at(-1)!;
  const connect = (url: string, protocols: string[], headers: Record<string, string>) => {
    connects.push({ url, protocols: [...protocols], headers: { ...headers } });
    const real = connectVoiceWebSocket(`ws://127.0.0.1:${port}${new URL(url).pathname}`, protocols, headers);
    const entry = { real, dark: false, listeners: [] as Array<(event: { data: unknown }) => void> };
    sockets.push(entry);
    real.addEventListener('message', (event: { data: unknown }) => {
      if (entry.dark) return;
      let frame = parse(event.data);
      if (dropping === frame.type) { dropping = undefined; lost += 1; return; }
      const bent = hostEntry !== undefined && frame.type === 'jarvis.live.entry';
      if (bent) {
        frame = { ...frame };
        for (const flag of ['windowsContext', 'windowsUnshare', 'windowsContextUpdates', 'shares', 'reserveVideo', 'homeBriefingVersion'] as const) {
          if (!(flag in hostEntry)) continue;
          if (hostEntry[flag] === undefined) delete frame[flag];
          else frame[flag] = hostEntry[flag];
        }
      }
      received.push(frame);
      const forwarded = bent ? { data: JSON.stringify(frame) } : event;
      for (const listener of entry.listeners) listener(forwarded);
    });
    return {
      get readyState() { return real.readyState as number; },
      send(data: string) {
        const frame = parse(data);
        sent.push(frame);
        order.push(`frame:${String(frame.type)}`);
        if (entry.dark) return;
        if (!bending || bending.type !== frame.type) return real.send(data);
        real.send(JSON.stringify({ ...frame, ...bending.changes }));
        bending = undefined;
      },
      close(code?: number, reason?: string) { if (!entry.dark) real.close(code, reason); },
      addEventListener(type: string, listener: (event: any) => void) {
        if (type === 'message') entry.listeners.push(listener);
        else real.addEventListener(type, listener);
      },
    };
  };
  return {
    sent, received, injected, order, connects, connect,
    /** The next inbound frame of this type never reaches the transport (a lost receipt). */
    dropNext(type: string) { dropping = type; },
    /** SIMULATED: the next outbound frame of this type reaches the host with these fields changed, as one written before the host moved on would. `sent` keeps what was written. */
    bendNext(type: string, changes: Frame) { bending = { type, changes }; },
    /** How many inbound frames have been dropped so far: a test that must not race the next frame waits for it. */
    get dropped() { return lost; },
    /** SIMULATED: a frame the host never sent, handed to the transport as if it had. */
    inject(frame: Frame) { injected.push(frame); for (const listener of last().listeners) listener({ data: JSON.stringify(frame) }); },
    /** SIMULATED: a frame the transport never wrote, sent on its real socket as a hostile or buggy renderer would. */
    forge(frame: Frame) { last().real.send(JSON.stringify(frame)); },
    /** SIMULATED: the connection goes. A clean close with a legal code: the socket cannot send a TCP reset. */
    loseSocket() { last().real.close(3000, 'rig'); },
    /** SIMULATED: the line this socket is on goes dead. Nothing goes either way and neither side is told; a later socket works. */
    goDark() { const entry = last(); entry.dark = true; cleanups.push(() => entry.real.close()); },
  };
}

// SIMULATED owner: what main would hand the transport. `ownerId` is the account History is read as; without it nothing is ever settled.
type WindowsPort = { shared?(): { tabId: string; title: string } | undefined; resolve(): Promise<Frame | undefined>; revoke(tabId: string, grant: string): void; holds?(tabId: string, grant: string): boolean };
async function world(options: Parameters<typeof startHarness>[0] = {}, supply: Frame = { token: windowsToken, ownerId }, windows?: WindowsPort, hostEntry?: HostEntry) {
  const harness = await startHarness(options);
  const tap = makeTap(harness.port, hostEntry);
  const clock = manualClock();
  const events: Frame[] = [];
  const ended: string[] = [];
  const state = { calls: 0, versions: 0, sdp: undefined as undefined | (() => string | { sdp: string; share?: string }) };
  const transport = createLiveTransport({
    origin: 'https://jarvis.test',
    owner: async () => supply,
    emit: (event: Frame) => events.push(event),
    connect: tap.connect,
    after: clock.after,
  });
  const peer = {
    answers: [] as string[],
    /** What the trial asked of each offer (the sources the host takes) and told each answer (whether the host negotiated the video). */
    asked: [] as unknown[],
    videos: [] as unknown[],
    closes: 0,
    createOffer: async (request?: Frame) => { tap.order.push('peer.offer'); peer.asked.push(request); return state.sdp ? state.sdp() : offerSdp(++state.versions); },
    applyAnswer: async (sdp: string, answered?: Frame) => { peer.answers.push(sdp); peer.videos.push(answered?.video); },
    close: () => { peer.closes += 1; tap.order.push('peer.close'); },
  };
  const listeners = new Set<(event: Frame) => void>();
  // SIMULATED: the shipped Realtime path is a spy. The trial may only start, stop and type into it; it must never be the default.
  const realtime = {
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    sendText: vi.fn(async (_id: string, _text: string): Promise<Frame> => ({ status: 'accepted', messageId: 'realtime-1' })),
    subscribe: (listener: (event: Frame) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  const trial = createLiveTrial({ transport, peer, realtime, windows, onEnded: (reason: string) => { ended.push(reason); } });
  cleanups.push(() => { trial.disarm(); transport.reset(); });
  return { harness, tap, clock, events, ended, state, transport, peer, realtime, trial, get calls() { return state.calls; } };
}
type World = Awaited<ReturnType<typeof world>>;

/** One armed start through the trial, the way Dan's Voice start would use it, then everything the host needs to be a live call with typed text. `extra` is what the started result adds (`sharing`); `briefing` is the Home message the call is about. */
async function enterLive(w: World, extra: Frame = {}, briefing?: { id: string; revision: string }) {
  w.trial.arm();
  expect(await w.trial.start(briefing)).toEqual({ status: 'started', mode: 'live', video: false, ...extra });
  w.state.calls += 1;
  const sid = w.harness.sid();
  await until(() => w.harness.service.attached(sid), 'the sideband');
  await until(() => w.transport.state().typedReady, 'typed ready');
  return { sid, grant: w.harness.binds.at(-1)!.grant };
}

const commentary = (w: World, sid: string) => w.harness.service.received(sid).filter(frame => frame.type === 'session.commentary.append').length;
const danRows = (w: World) => w.harness.store.messages.filter(message => message.role === 'dan');
const pressRows = (w: World, n: number) => danRows(w).filter(message => message.submission?.id === id(n));
const loggedAll = (w: World, message: string, ...parts: string[]) => w.harness.logs.filter(line => line.includes(`"msg":"${message}"`) && parts.every(part => line.includes(part))).length;
const liveEnded = (w: World) => w.events.filter(event => event.type === 'live.ended');

/** The renderer is told what happened, never who: no token, grant, epoch or session identity in anything a window could read. */
function expectNoAuthority(w: World, ...values: unknown[]) {
  const text = JSON.stringify([w.events, ...values]);
  expect(text).not.toContain(windowsToken);
  for (const bind of w.harness.binds) expect(text).not.toContain(bind.grant.grantId);
  expect(text).not.toMatch(/"(grantId|jarvisSessionId|epoch|sdpAnswer)"/u);
}

/** Every typed frame the Windows client wrote or the host sent is on the strict contract of the host's own revision. */
function expectOnContract(tap: ReturnType<typeof makeTap>) {
  const schemas: Record<string, { safeParse(value: unknown): { success: boolean } }> = {
    [TYPED]: voiceInputTextSchema,
    [`${TYPED}.ready`]: voiceInputTextReadySchema,
    [`${TYPED}.receipt`]: voiceInputTextReceiptSchema,
    'jarvis.voice.reply.unavailable': voiceReplyUnavailableSchema,
  };
  const checked = [...tap.sent, ...tap.received].filter(frame => schemas[String(frame.type)]);
  expect(checked.length).toBeGreaterThan(0);
  for (const frame of checked) expect({ type: frame.type, onContract: schemas[String(frame.type)]!.safeParse(frame).success }).toEqual({ type: frame.type, onContract: true });
}

/** What Dan's composer does with the trial: it is the mirror of the Windows hook (live-typed-path.mjs). The binding it keeps is opaque, never the grant. */
function composerFor(w: World, first: number) {
  let next = first;
  const sentUnder = new Map<string, Frame>();
  const binding = () => ({ jarvisSessionId: 'windows-live', grantId: `call-${w.calls}`, epoch: 1 });
  return createTypedComposer({
    host: {
      binding,
      async sendText(clientMessageId: string, text: string) {
        const under = binding();
        sentUnder.set(clientMessageId, under);
        try { return { ...(await w.trial.sendText(clientMessageId, text)), binding: under }; }
        catch (error) { return { status: 'refused', message: (error as Error).message, binding: under }; }
      },
      subscribe: (listener: (event: Frame) => void) => w.transport.subscribe((event: Frame) => listener(event.type === lateReceiptType ? { ...event, binding: sentUnder.get(String(event.clientMessageId)) } : event)),
    },
    now: () => Date.now(),
    newId: () => id(next++),
  });
}

// SIMULATED History: the host's store projected into the shape of the storage binding (a04ce632a history_binding), read as the owner. The store keeps no source
// turn, so each press is projected with its own message id as its source turn, as the pinned fixture does. `edit` bends one row to make a near miss.
const page = (w: World, edit: (row: Frame) => Frame = row => row) => ({
  owner: ownerId,
  messages: danRows(w).map(message => edit({ messageId: message.id, conversationId: message.sessionId, text: message.text, submissionId: message.submission?.id, submissionKind: message.submission?.kind, sourceTurnId: message.id })),
});
const notFound = (...ids: string[]) => ids.map(id => ({ id, status: 'not_found' }));

/** End before ready: what the client may and may not have sent, and what it may and may not have kept. */
function expectNothingStamped(w: World) {
  expect(w.tap.sent.map(frame => String(frame.type))).toEqual(['jarvis.live.offer', 'jarvis.live.end']);
  expect(JSON.stringify(w.tap.sent)).not.toMatch(/grantId|jarvisSessionId|epoch/u);
  expect(w.tap.received.some(frame => frame.type === 'jarvis.live.ready')).toBe(false);
  expect(w.peer.answers).toEqual([]);
  expect(w.peer.closes).toBe(1);
  expect(w.tap.order.indexOf('peer.close')).toBeLessThan(w.tap.order.indexOf('frame:jarvis.live.end'));
  expect(w.transport.state().bound).toBe(false);
  expect(w.events.some(event => event.type === 'live.ready')).toBe(false);
  expect(w.realtime.start).not.toHaveBeenCalled();
}

/**
 * A call the host or the network ended: the device stops, nothing reconnects, and nothing silently becomes a Realtime call.
 * `retained` is a lost socket: the host ends the call, its grant and its Foundry session but keeps the conversation open for a return, and ends it only when a new call starts (or the service stops).
 */
async function expectEnded(w: World, sid: string, reason: string, { retained = false } = {}) {
  await until(() => w.ended.length === 1, 'the call to end');
  expect(w.ended).toEqual([reason]);
  expect(liveEnded(w)).toEqual([{ type: 'live.ended', reason }]);
  await until(() => w.harness.closes(sid) === 1, 'session.close at Foundry');
  if (!retained) await until(() => w.harness.store.ended.length === 1, 'the conversation to end');
  w.clock.advance(60_000);
  await quiet();
  if (retained) expect(w.harness.store.ended).toEqual([]);
  expect(w.tap.connects).toHaveLength(1);
  expect(w.trial.mode()).toBe('idle');
  expect(w.peer.closes).toBe(1);
  expect(w.realtime.start).not.toHaveBeenCalled();
  expect(w.harness.closes(sid)).toBe(1);
}

describe('Windows Live client: enter, ready and the immediate hangup', () => {
  it('enters, offers once, binds ready and hangs up at once with the device stopped first and no request id; ready is not a save, a dispatch or a word heard', async () => {
    const w = await world();
    const { sid, grant } = await enterLive(w);
    expect(grant.origin).toBe('windows');
    // The main process authenticates: the owner session token and the Windows scope go on the socket, and nowhere else.
    expect(w.tap.connects).toEqual([{ url: 'wss://jarvis.test/voice/live', protocols: ['jarvis.voice.v2', `jarvis.auth.${windowsToken}`], headers: { 'x-jarvis-voice-scope': 'windows' } }]);
    expect(w.tap.received[0]).toEqual({ type: 'jarvis.live.entry', experimental: true, scope: 'windows', maxSdpChars: 65536, ...(hostAdvertises ? { windowsContext: true } : {}), ...(hostUnshare ? { windowsUnshare: true } : {}), ...(hostFollows ? { windowsContextUpdates: true } : {}), ...(hostVideo ? { shares: hostShareKinds } : {}), ...reserveKey });
    expect(w.tap.sent).toEqual([{ type: 'jarvis.live.offer', sdp: expect.stringContaining('v=0') }]);
    expect(w.peer.answers).toEqual([expect.stringContaining('v=0')]);
    expect(w.transport.state()).toMatchObject({ phase: 'live', bound: true, staleDropped: 0 });
    // Delivery only: nothing is saved, dispatched or said to be heard because the call is ready.
    expect(w.harness.store.messages).toEqual([]);
    expect(w.harness.started).toEqual([]);
    expect(w.realtime.start).not.toHaveBeenCalled();
    expect(w.events).toContainEqual({ type: 'live.ready', video: false });
    expectNoAuthority(w);

    const stopped = await w.trial.stop();
    expect(stopped).toEqual({ status: 'ended', mode: 'live', hangup: { status: 'ended', reason: 'hangup' } });
    expect(w.tap.sent[1]).toEqual({ type: 'jarvis.live.hangup', jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch: 1 });
    expect(w.tap.order).toEqual(['peer.offer', 'frame:jarvis.live.offer', 'peer.close', 'frame:jarvis.live.hangup']);
    await until(() => w.harness.closes(sid) === 1, 'session.close at Foundry');
    await until(() => w.harness.store.ended.length === 1, 'the conversation to end');
    expect(w.harness.store.ended).toEqual([{ id: '1', usage: { allowWallClockFallback: false } }]);
    expect(w.ended).toEqual(['end']);
    expect(liveEnded(w)).toEqual([{ type: 'live.ended', reason: 'hangup' }]);
    expect(w.trial.mode()).toBe('idle');
    expect(w.harness.started).toEqual([]);
    expectNoAuthority(w, stopped);
  }, TEST_MS);

  it('hangs up a Live call with a request id when one is given, and falls back to End, never to nothing, when the id cannot be used', async () => {
    const w = await world();
    const { grant } = await enterLive(w);
    expect(await w.transport.hangup('dan-hangup_1')).toEqual({ status: 'ended', reason: 'hangup' });
    expect(w.tap.sent[1]).toEqual({ type: 'jarvis.live.hangup', jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch: 1, requestId: 'dan-hangup_1' });
    await until(() => w.harness.store.ended.length === 1, 'the conversation to end');

    await enterLive(w);
    const before = w.tap.sent.length;
    expect(await w.transport.hangup('not a request id')).toEqual({ status: 'ended', reason: 'end' });
    expect(w.tap.sent.slice(before)).toEqual([{ type: 'jarvis.live.end' }]);
    await until(() => w.harness.store.ended.length === 2, 'the second conversation to end');
  }, TEST_MS);
});

describe('Windows Live client: End before any stamped frame', () => {
  it('End after the entry and before the offer is one unstamped frame: nothing is minted, no stamped control is sent', async () => {
    const w = await world();
    expect(await w.transport.start()).toEqual({ status: 'entry', windowsContext: hostAdvertises, windowsUnshare: hostUnshare, shares: hostShareKinds, ...reserveKey });
    // No binding yet: a control is refused locally and sends nothing.
    expect(await w.transport.stop({ kind: 'speech' })).toEqual({ status: 'rejected', reason: 'not_live', local: true });
    expect(w.tap.sent).toEqual([]);
    expect(await w.transport.hangup()).toEqual({ status: 'ended', reason: 'end' });
    expect(w.tap.sent).toEqual([{ type: 'jarvis.live.end' }]);
    await quiet();
    expect(liveEnded(w)).toEqual([{ type: 'live.ended', reason: 'end' }]);
    expect(w.harness.store.created).toEqual([]);
    expect(w.harness.binds).toEqual([]);
    expect(w.harness.service.creates).toEqual([]);
    expect(w.transport.state().bound).toBe(false);
  }, TEST_MS);

  it('End while the conversation is still being created: the device stops first, no ready is sent or bound, the conversation ends once and nothing reaches Foundry', async () => {
    const w = await world();
    const gate = w.harness.store.hold();
    w.harness.gates.push(gate);
    w.trial.arm();
    const starting = w.trial.start();
    await until(() => w.harness.store.created.length === 1, 'the conversation request');
    expect(await w.trial.stop()).toEqual({ status: 'ended', mode: 'starting' });
    expect(await starting).toEqual({ status: 'ended', reason: 'end' });
    gate.release();
    await until(() => w.harness.store.ended.length === 1, 'the conversation to end');
    await quiet();
    expectNothingStamped(w);
    expect(w.harness.store.ended).toEqual([{ id: '1', usage: { allowWallClockFallback: false } }]);
    expect(w.harness.binds).toEqual([]);
    expect(w.harness.service.creates).toEqual([]);
    expect(w.harness.service.sessionIds()).toEqual([]);
  }, TEST_MS);

  it('End while the Foundry session is still being created: no ready is sent or bound, and the late session is closed exactly once by the host', async () => {
    const w = await world();
    const held = w.harness.service.holdNextCreate();
    w.harness.gates.push(held);
    w.trial.arm();
    const starting = w.trial.start();
    await until(() => w.harness.binds.length === 1, 'the grant to be minted');
    await quiet(75);
    expect(w.harness.service.creates).toEqual([]);
    expect(await w.trial.stop()).toEqual({ status: 'ended', mode: 'starting' });
    expect(await starting).toEqual({ status: 'ended', reason: 'end' });
    held.release();
    await until(() => w.harness.service.sessionIds().length === 1, 'the late Foundry session');
    const sid = w.harness.sid();
    await until(() => w.harness.closes(sid) === 1, 'the orphan close request');
    w.harness.service.closeSession(sid, 'close_requested', { input_tokens: 12 });
    await until(() => w.harness.logged('voice.live_entry.orphan_closed') === 1, 'the orphan close to be confirmed');
    await until(() => w.harness.store.ended.length === 1, 'the conversation to end');
    await quiet();
    expectNothingStamped(w);
    expect(w.harness.closes(sid)).toBe(1);
    expect(w.harness.store.ended).toHaveLength(1);
  }, TEST_MS);
});

describe('Windows Live client: a stale epoch, a wrong grant and a replaced call', () => {
  it('a new epoch keeps the call: the old epoch\'s end arrives after the new ready and is dropped, injected stale frames are dropped, and the host refuses forged old controls', async () => {
    const w = await world();
    const { sid, grant } = await enterLive(w);
    expect(await w.transport.offer(offerSdp(2))).toMatchObject({ status: 'ready', video: false });
    await until(() => w.transport.state().staleDropped >= 1, 'the old epoch frame');
    expect(w.tap.received.filter(frame => frame.type === 'jarvis.live.ready').map(frame => frame.epoch)).toEqual([1, 2]);
    expect(w.tap.received.filter(frame => frame.type === 'jarvis.live.session.ended')).toEqual([expect.objectContaining({ reason: 'replaced', epoch: 1, grantId: grant.grantId })]);
    expect(w.transport.state()).toMatchObject({ phase: 'live', bound: true, staleDropped: 1 });
    expect(w.events.some(event => event.type === 'live.session.ended')).toBe(false);
    await until(() => w.harness.closes(sid) === 1, 'the old session to be closed');

    // SIMULATED host frames: another grant, another session, an older epoch, and work nobody announced as retained are not about this call.
    const own = { jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId };
    const before = w.events.length;
    w.tap.inject({ type: 'jarvis.live.state', state: 'degraded', ...own, grantId: 'another-grant', epoch: 2 });
    w.tap.inject({ type: 'jarvis.live.state', state: 'degraded', ...own, jarvisSessionId: 'another-session', epoch: 2 });
    w.tap.inject({ type: 'jarvis.live.session.ended', reason: 'replaced', reconnectable: true, retainedCallIds: [], ...own, epoch: 1 });
    w.tap.inject({ type: 'jarvis.live.work.finished', delegationId: 'delegation-9', callId: 'call-9', outcome: 'done', ...own, epoch: 1 });
    expect(w.transport.state()).toMatchObject({ phase: 'live', bound: true, staleDropped: 5 });
    expect(w.events).toHaveLength(before);

    // SIMULATED client: a forged control with the old epoch, another grant or another session reaches the real host and is refused there.
    const forged = (name: string, override: Frame) => {
      const requestId = `forged-${name}`;
      w.tap.forge({ type: 'jarvis.live.stop', ...own, epoch: 2, target: { kind: 'speech' }, ...override, requestId });
      return requestId;
    };
    const results = [forged('epoch', { epoch: 1 }), forged('grant', { grantId: 'another-grant' }), forged('session', { jarvisSessionId: 'another-session' })];
    await until(() => w.tap.received.filter(frame => frame.type === 'jarvis.live.control.result').length === 3, 'three control results');
    const reasons = Object.fromEntries(w.tap.received.filter(frame => frame.type === 'jarvis.live.control.result').map(frame => [frame.requestId, (frame.result as Frame).reason]));
    expect(reasons).toEqual({ [results[0]!]: 'stale_epoch', [results[1]!]: 'stale_grant', [results[2]!]: 'session_mismatch' });
    // Nothing was stopped or ended, and the control the client makes itself is the current binding's.
    expect(w.transport.state()).toMatchObject({ phase: 'live', bound: true });
    expect((await w.transport.stop({ kind: 'speech' })).status).not.toBe('rejected');
    expect(w.tap.sent.at(-1)).toMatchObject({ type: 'jarvis.live.stop', ...own, epoch: 2 });
    expect(w.harness.store.ended).toEqual([]);
    expect(w.harness.service.creates).toHaveLength(2);
    expectNoAuthority(w);
  }, TEST_MS);

  it('a second socket for the same owner replaces the call: the first ends as replaced, the device stops, its controls are refused locally and Realtime does not start', async () => {
    const w = await world();
    const { sid } = await enterLive(w);
    const second = w.harness.device({ token: windowsToken, path: '/voice/live' });
    const secondCall = await enter(w.harness, second, 2);
    expect(secondCall.jarvisSessionId).toBe('2');
    await expectEndedBy(w, sid, 'replaced');
    expect(w.harness.store.ended).toEqual([{ id: '1', usage: { allowWallClockFallback: false } }]);
    expect(w.harness.closes(secondCall.sessionId)).toBe(0);
    expect(second.state()).toBe('live');

    const sent = w.tap.sent.length;
    expect(await w.transport.stop({ kind: 'speech' })).toEqual({ status: 'rejected', reason: 'not_live', local: true });
    expect(await w.transport.hangup()).toEqual({ status: 'ended', reason: 'end' });
    expect(w.tap.sent).toHaveLength(sent);
  }, TEST_MS);
});

// The one place "replaced" differs from the others: the host's own end frame closes the second call's sibling, not this one, so the second device stays up.
async function expectEndedBy(w: World, sid: string, reason: string) {
  await until(() => w.ended.length === 1, 'the call to end');
  expect(w.ended).toEqual([reason]);
  expect(liveEnded(w)).toEqual([{ type: 'live.ended', reason }]);
  await until(() => w.harness.closes(sid) === 1, 'session.close at Foundry');
  await until(() => w.harness.store.ended.length === 1, 'the conversation to end');
  expect(w.trial.mode()).toBe('idle');
  expect(w.peer.closes).toBe(1);
  expect(w.realtime.start).not.toHaveBeenCalled();
}

describe('Windows Live client: work that keeps running across an epoch', () => {
  // The host runs one work turn at a time on its ask lane. A new epoch (a second offer on the same socket) keeps it and names it to the device.
  async function workAcrossAnEpoch(w: World) {
    const { sid, grant } = await enterLive(w);
    w.harness.voiceAsk(sid, 'delegation-1', 'call-1');
    await until(() => w.harness.started.length === 1, 'the work turn');
    await until(() => w.events.some(event => event.type === 'live.work'), 'the work announcement');
    expect(w.events.filter(event => event.type === 'live.work')).toEqual([{ type: 'live.work', phase: 'started', callId: 'call-1', delegationId: 'delegation-1', tool: 'ask_jarvis' }]);
    expect(await w.transport.offer(offerSdp(2))).toMatchObject({ status: 'ready' });
    await until(() => w.events.some(event => event.type === 'live.session.resumed'), 'the resumed frame');
    expect(w.events.find(event => event.type === 'live.session.resumed')).toEqual({ type: 'live.session.resumed', retained: [{ callId: 'call-1', delegationId: 'delegation-1', tool: 'ask_jarvis' }] });
    expect(w.transport.state().retained).toEqual(['call-1']);
    expect(w.harness.started).toHaveLength(1);
    expect(w.harness.started[0]!.signal.aborted).toBe(false);
    return { sid, grant };
  }

  it('stops retained work by the epoch it was started in under the current binding, never runs it again, and refuses a call it does not know', async () => {
    const w = await world();
    const { grant } = await workAcrossAnEpoch(w);
    expect(await w.transport.stopRetained('unknown')).toEqual({ status: 'rejected', reason: 'unknown_work', local: true });
    const sent = w.tap.sent.length;
    const stopped = await w.transport.stopRetained('call-1');
    expect(w.tap.sent.slice(sent)).toEqual([{
      type: 'jarvis.live.stop', jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch: 2,
      requestId: expect.stringMatching(/^live-\d+$/u), target: { kind: 'retained_work', epoch: 1, callId: 'call-1' },
    }]);
    expect(stopped).toMatchObject({ status: 'applied' });
    await until(() => w.harness.started[0]!.signal.aborted, 'call-1 to be stopped');
    expect(w.harness.started).toHaveLength(1);
    expect(w.transport.state()).toMatchObject({ phase: 'live', bound: true });
    expectNoAuthority(w, stopped);
  }, TEST_MS);

  it('accepts the finish of retained work stamped with its original epoch, only because it was named as retained, and ends it with the call', async () => {
    const w = await world();
    await workAcrossAnEpoch(w);
    w.harness.held.get('call-1')!('Done.');
    await until(() => w.events.some(event => event.type === 'live.work' && event.phase === 'finished'), 'the retained finish');
    expect(w.tap.received.find(frame => frame.type === 'jarvis.live.work.finished')).toMatchObject({ callId: 'call-1', epoch: 1 });
    expect(w.events.find(event => event.type === 'live.work' && event.phase === 'finished')).toMatchObject({ callId: 'call-1', delegationId: 'delegation-1', retained: true });
    expect(w.transport.state().retained).toEqual([]);
    expect(w.harness.started).toHaveLength(1);
    expectNoAuthority(w);
    await w.trial.stop();
    await until(() => w.harness.store.ended.length === 1, 'the conversation to end');
    await until(() => w.harness.closes(w.harness.sid()) === 1, 'the second session to be closed');
  }, TEST_MS);

  // SIMULATED host frames: the host announces the registration of a watch (`watch_for_change`) as brief work under its own call and delegation (the host's own transport test pins that shape); this host does not run it.
  it('takes a watch registration announced beside running work as brief work of its own: the call, the running work and its stop stay untouched, and the registration leaves nothing behind', async () => {
    const w = await world();
    const { sid, grant } = await enterLive(w);
    w.harness.voiceAsk(sid, 'delegation-1', 'call-1');
    await until(() => w.harness.started.length === 1, 'the provider work turn');
    await until(() => w.events.some(event => event.type === 'live.work'), 'the work announcement');
    const mark = callMark(w, sid);
    const own = { jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch: 1 };
    const seen = w.events.length;
    const sent = w.tap.sent.length;

    w.tap.inject({ type: 'jarvis.live.work.started', callId: 'call-watch', delegationId: 'delegation-watch', tool: 'watch_for_change', ...own });
    w.tap.inject({ type: 'jarvis.live.work.finished', callId: 'call-watch', delegationId: 'delegation-watch', outcome: 'answered', ...own });
    await until(() => w.events.length === seen + 2, 'the registration to be announced and finished');
    expect(w.events.slice(seen)).toEqual([
      { type: 'live.work', phase: 'started', callId: 'call-watch', delegationId: 'delegation-watch', tool: 'watch_for_change' },
      { type: 'live.work', phase: 'finished', callId: 'call-watch', delegationId: 'delegation-watch', outcome: 'answered' },
    ]);
    // Nothing was asked of the host, the running work was not stopped or answered, and the call is as it was.
    expect(w.tap.sent.slice(sent)).toEqual([]);
    expect(w.harness.started).toHaveLength(1);
    expect(w.harness.started[0]!.signal.aborted).toBe(false);
    expect(w.transport.state()).toMatchObject({ staleDropped: 0, effectsRejected: 0, stopped: [] });
    expectCallUntouched(w, sid, mark);

    // The running work's own finish still arrives once, under its own identity.
    w.harness.held.get('call-1')!('Done.');
    await until(() => works(w).some(event => event.phase === 'finished' && event.callId === 'call-1'), 'the running work to finish');
    expect(works(w).filter(event => event.callId === 'call-1').map(event => event.phase)).toEqual(['started', 'finished']);
    expect(w.events.filter(event => event.type === 'live.notice')).toEqual([]);
    expectNoAuthority(w);
  }, TEST_MS);
});

const stamped = { stopLink: true, spokenOrigin: () => ({ clientId: '7c1f1c4e-0a3b-4f5d-9e2a-3b6d8c0f1a21', ownerId, surface: 'desktop' }) } as Parameters<typeof startHarness>[0];
const effects = (w: World) => w.events.filter(event => event.type === 'live.work' && event.phase === 'effect');

// A typed lookup is a feature of the broker, which the pinned host cb339f209 carries; the runner sets LIVE_CLIENT_LOOKUPS=1 for it, and the tests below are skipped on a host without the broker.
const lookupHost = process.env.LIVE_CLIENT_LOOKUPS === '1';
const works = (w: World) => w.events.filter(event => event.type === 'live.work');
const foundryFrames = (w: World, sid: string) => w.harness.service.received(sid).length;

/** A typed Send whose answer is a lookup: the host announces it as `typed_<messageId>`, never under a delegation. */
async function lookup(w: World, n: number) {
  const receipt = await w.trial.sendText(id(n), `Question ${n}?`);
  expect(receipt).toMatchObject({ status: 'accepted' });
  const callId = `typed_${(receipt as { messageId: string }).messageId}`;
  await until(() => w.transport.state().lookups.includes(callId), `${callId} to be announced`);
  return callId;
}

const callMark = (w: World, sid: string) => ({ frames: foundryFrames(w, sid), foundryCloses: w.harness.closes(sid), peerCloses: w.peer.closes });

/** Dan's audio as far as this rig can tell: since `mark` nothing was sent to Foundry, closed, or handed to Realtime. */
function expectAudioUntouched(w: World, sid: string, mark: ReturnType<typeof callMark>) {
  expect(callMark(w, sid)).toEqual(mark);
  expect(w.realtime.start).not.toHaveBeenCalled();
  expect(w.realtime.stop).not.toHaveBeenCalled();
}

function expectCallUntouched(w: World, sid: string, mark: ReturnType<typeof callMark>) {
  expectAudioUntouched(w, sid, mark);
  expect(w.transport.state()).toMatchObject({ phase: 'live', bound: true });
}

/** A provider call that holds the lane, lookup `a` answered with its `work.finished` lost on the way (the host's own frame is dropped), and lookup `b` running beside it. */
async function lostFinish(w: World, sid: string) {
  w.harness.voiceAsk(sid, 'delegation-1', 'call-1');
  await until(() => w.harness.started.length === 1, 'the provider work turn');
  const a = await lookup(w, 1);
  const b = await lookup(w, 2);
  w.harness.held.get('call-1')!('Done.');
  await until(() => w.harness.started.length === 2 && works(w).some(event => event.phase === 'finished' && event.callId === 'call-1'), 'the first lookup to run');
  w.tap.dropNext('jarvis.live.work.finished');
  const dropped = w.tap.dropped;
  w.harness.held.get(a)!('Your next meeting is at ten.');
  await until(() => w.tap.dropped === dropped + 1, 'the finish to be lost');
  await until(() => w.harness.started.length === 3, 'the other lookup to run');
  return { a, b };
}

describe.skipIf(!lookupHost)('Windows Live client: a typed lookup beside provider work', () => {
  it('is announced under its own call id with no delegation, and a named stop on it leaves the provider call, the other lookup and the audio alone', async () => {
    const w = await world();
    const { sid, grant } = await enterLive(w);
    w.harness.voiceAsk(sid, 'delegation-1', 'call-1');
    await until(() => w.harness.started.length === 1, 'the provider work turn');
    const first = await lookup(w, 1);
    const second = await lookup(w, 2);
    expect(works(w)).toEqual([
      { type: 'live.work', phase: 'started', callId: 'call-1', delegationId: 'delegation-1', tool: 'ask_jarvis' },
      { type: 'live.work', phase: 'started', callId: first, tool: 'ask_jarvis' },
      { type: 'live.work', phase: 'started', callId: second, tool: 'ask_jarvis' },
    ]);
    // REAL: the host's own frame carries no delegation either, and the client invents none.
    expect(w.tap.received.filter(frame => frame.type === 'jarvis.live.work.started' && String(frame.callId).startsWith('typed_')).map(frame => 'delegationId' in frame)).toEqual([false, false]);
    expect(works(w).slice(1).map(event => Object.keys(event))).toEqual([['type', 'phase', 'callId', 'tool'], ['type', 'phase', 'callId', 'tool']]);
    // A lookup is never device motion: nothing is stopped, nothing is retained, and the provider call is the only work the host would run now.
    expect(w.transport.state()).toMatchObject({ lookups: [first, second], retained: [], stopped: [] });
    expect(w.harness.started.map(run => run.callId)).toEqual(['call-1']);

    const mark = callMark(w, sid);
    const sent = w.tap.sent.length;
    const stopped = await w.transport.stopRetained(first);
    expect(w.tap.sent.slice(sent)).toEqual([{
      type: 'jarvis.live.stop', jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch: 1,
      requestId: expect.stringMatching(/^live-\d+$/u), target: { kind: 'retained_work', epoch: 1, callId: first },
    }]);
    // It was queued behind the provider call: the host's receipt says it never started, which is all that it says.
    expect(stopped).toEqual({ status: 'applied', stoppedCallIds: [first], receipt: { scope: 'work', workTouched: true, calls: [{ callId: first, tool: 'ask_jarvis', effect: 'never_started' }] } });
    expect(works(w).at(-1)).toEqual({ type: 'live.work', phase: 'finished', callId: first, outcome: 'stopped' });
    expect(Object.keys(works(w).at(-1)!)).toEqual(['type', 'phase', 'callId', 'outcome']);
    expect(w.harness.started[0]!.signal.aborted).toBe(false);
    expect(w.transport.state()).toMatchObject({ lookups: [second], retained: [], stopped: [] });
    expectCallUntouched(w, sid, mark);

    // The provider call and the other lookup run on, each under its own identity, and the stopped lookup never runs.
    w.harness.held.get('call-1')!('Done.');
    await until(() => w.harness.started.length === 2, 'the other lookup to run');
    expect(w.harness.started.map(run => run.callId)).toEqual(['call-1', second]);
    expect(works(w).at(-1)).toEqual({ type: 'live.work', phase: 'finished', callId: 'call-1', delegationId: 'delegation-1', outcome: 'answered' });
    w.harness.held.get(second)!('Your next meeting is at ten.');
    await until(() => w.transport.state().lookups.length === 0, 'the other lookup to finish');
    expect(works(w).at(-1)).toEqual({ type: 'live.work', phase: 'finished', callId: second, outcome: 'answered' });
    expect(w.harness.started.map(run => run.callId)).toEqual(['call-1', second]);
    expectNoAuthority(w, stopped);
  }, TEST_MS);

  it('is listed again after a reconnect under the epoch it began in, stopped by that epoch under the new binding, and its finish is accepted once', async () => {
    const w = await world();
    const { sid, grant } = await enterLive(w);
    w.harness.voiceAsk(sid, 'delegation-1', 'call-1');
    await until(() => w.harness.started.length === 1, 'the provider work turn');
    const running = await lookup(w, 1);
    const queued = await lookup(w, 2);
    w.harness.held.get('call-1')!('Done.');
    await until(() => w.harness.started.length === 2, 'the first lookup to run');

    expect(await w.transport.offer(offerSdp(2))).toMatchObject({ status: 'ready' });
    await until(() => w.events.some(event => event.type === 'live.session.resumed'), 'the resumed frame');
    // REAL: the host lists the lookups with the epoch they began in; the client publishes them with no epoch and no delegation.
    expect(w.tap.received.find(frame => frame.type === 'jarvis.live.session.resumed')).toMatchObject({ epoch: 2, retained: [{ epoch: 1, callId: running }, { epoch: 1, callId: queued }] });
    expect(w.events.find(event => event.type === 'live.session.resumed')).toEqual({ type: 'live.session.resumed', retained: [{ callId: running, tool: 'ask_jarvis' }, { callId: queued, tool: 'ask_jarvis' }] });
    expect(w.transport.state()).toMatchObject({ lookups: [running, queued], retained: [] });

    const mark = callMark(w, sid);
    const sent = w.tap.sent.length;
    const stopped = await w.transport.stopRetained(running);
    expect(w.tap.sent.slice(sent)).toEqual([{
      type: 'jarvis.live.stop', jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch: 2,
      requestId: expect.stringMatching(/^live-\d+$/u), target: { kind: 'retained_work', epoch: 1, callId: running },
    }]);
    // It was running: the host aborted its turn and can only say it is unconfirmed what that did.
    expect(stopped).toEqual({ status: 'applied', stoppedCallIds: [running], receipt: { scope: 'work', workTouched: true, calls: [{ callId: running, tool: 'ask_jarvis', effect: 'unconfirmed' }] } });
    expect(w.harness.started[1]!.signal.aborted).toBe(true);
    expect(works(w).at(-1)).toEqual({ type: 'live.work', phase: 'finished', callId: running, outcome: 'stopped', retained: true });
    // The stopped run settles late with an answer: the host withholds it (no reply is stored or written to Foundry), and only then does the queued lookup get the lane.
    w.harness.held.get(running)!('Too late.');
    await until(() => w.harness.started.length === 3, 'the queued lookup to run');
    expect(w.harness.started[2]!.callId).toBe(queued);
    expect(w.harness.started[2]!.signal.aborted).toBe(false);
    expect(w.harness.store.messages.filter(message => message.role === 'jarvis')).toEqual([]);
    expectCallUntouched(w, sid, mark);

    w.harness.held.get(queued)!('Your next meeting is at ten.');
    await until(() => works(w).some(event => event.phase === 'finished' && event.callId === queued), 'the finish of the lookup kept across the epoch');
    expect(works(w).at(-1)).toEqual({ type: 'live.work', phase: 'finished', callId: queued, outcome: 'answered', retained: true });
    // SIMULATED: the same finish again, and a late answer for the lookup that was stopped, are about nothing that is running.
    const published = works(w).length;
    const stale = w.transport.state().staleDropped;
    w.tap.inject(w.tap.received.find(frame => frame.type === 'jarvis.live.work.finished' && frame.callId === queued)!);
    w.tap.inject({ type: 'jarvis.live.work.finished', callId: running, outcome: 'answered', jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch: 1 });
    expect({ published: works(w).length - published, stale: w.transport.state().staleDropped - stale }).toEqual({ published: 0, stale: 2 });
    expect(w.transport.state()).toMatchObject({ lookups: [], retained: [] });
    expectNoAuthority(w, stopped);
  }, TEST_MS);

  it('a separate all_work stops the running provider call and every lookup beside it, once: one receipt with a line for each, one finish for each, an effect proven by none, and later work stays usable', async () => {
    const w = await world();
    const { sid, grant } = await enterLive(w);
    w.harness.voiceAsk(sid, 'delegation-1', 'call-1');
    await until(() => w.harness.started.length === 1, 'the provider work turn');
    const a = await lookup(w, 1);
    const b = await lookup(w, 2);
    const mark = callMark(w, sid);
    const sent = w.tap.sent.length;

    // Dan presses Stop all twice before the host answers: one frame is sent, and both presses are given that one answer.
    const [all, again] = await Promise.all([w.transport.stop({ kind: 'all_work' }), w.transport.stop({ kind: 'all_work' })]);
    expect(w.tap.sent.slice(sent)).toEqual([{
      type: 'jarvis.live.stop', jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch: 1,
      requestId: expect.stringMatching(/^live-\d+$/u), target: { kind: 'all_work' },
    }]);
    expect(again).toEqual(all);
    // REAL: the provider call was running (unconfirmed), the lookups were queued behind it (never started), each in its own receipt line, and a lookup line has no delegation.
    expect(all).toMatchObject({ status: 'applied', receipt: { scope: 'work', workTouched: true } });
    expect([...(all as { stoppedCallIds: string[] }).stoppedCallIds].sort()).toEqual(['call-1', a, b].sort());
    const calls = (all as { receipt: { calls: Frame[] } }).receipt.calls;
    expect(calls).toHaveLength(3);
    expect(calls).toEqual(expect.arrayContaining([
      { callId: 'call-1', delegationId: 'delegation-1', tool: 'ask_jarvis', effect: 'unconfirmed' },
      { callId: a, tool: 'ask_jarvis', effect: 'never_started' },
      { callId: b, tool: 'ask_jarvis', effect: 'never_started' },
    ]));
    expect(calls.filter(call => call.callId !== 'call-1').map(call => 'delegationId' in call)).toEqual([false, false]);
    const finished = works(w).filter(event => event.phase === 'finished');
    expect(finished).toHaveLength(3);
    expect(finished).toEqual(expect.arrayContaining([
      { type: 'live.work', phase: 'finished', callId: 'call-1', delegationId: 'delegation-1', outcome: 'stopped' },
      { type: 'live.work', phase: 'finished', callId: a, outcome: 'stopped' },
      { type: 'live.work', phase: 'finished', callId: b, outcome: 'stopped' },
    ]));
    expect(finished.filter(event => event.callId !== 'call-1').map(event => Object.keys(event))).toEqual([['type', 'phase', 'callId', 'outcome'], ['type', 'phase', 'callId', 'outcome']]);
    expect(w.harness.started.map(run => run.callId)).toEqual(['call-1']);
    expect(w.harness.started[0]!.signal.aborted).toBe(true);
    expect(w.transport.state()).toMatchObject({ lookups: [], retained: [], stopped: [] });
    expect(w.events.filter(event => event.type === 'live.notice')).toEqual([]);
    expectCallUntouched(w, sid, mark);

    // A press with nothing left to stop is its own answer, and it is not a second cancel of anything.
    const nothing = await w.transport.stop({ kind: 'all_work' });
    expect(nothing).toEqual({ status: 'nothing_running' });
    expect(works(w).filter(event => event.phase === 'finished')).toHaveLength(3);

    // The stopped run settles late: the host withholds its answer, and only then is the lane free. The call is still usable: a new lookup runs, and is answered, under its own identity.
    w.harness.held.get('call-1')!('Too late.');
    const next = await lookup(w, 3);
    await until(() => w.harness.started.length === 2, 'the next lookup to run');
    w.harness.held.get(next)!('Your next meeting is at ten.');
    await until(() => w.transport.state().lookups.length === 0, 'the next lookup to finish');
    expect(works(w).at(-1)).toEqual({ type: 'live.work', phase: 'finished', callId: next, outcome: 'answered' });
    // The answer of the later lookup is the host's own injection to Foundry; the call itself (its socket, its peer, the shipped Realtime path) was never touched.
    expect({ ...callMark(w, sid), frames: 0 }).toEqual({ ...mark, frames: 0 });
    expect(w.transport.state()).toMatchObject({ phase: 'live', bound: true });
    expect(w.realtime.start).not.toHaveBeenCalled();
    expect(w.realtime.stop).not.toHaveBeenCalled();
    expectNoAuthority(w, all, nothing);
  }, TEST_MS);

  it('a named stop whose receipt never arrives is unconfirmed, and a late receipt, a late answer and a second stop change nothing; a separate all_work then names only the work still running', async () => {
    const w = await world();
    const { sid, grant } = await enterLive(w);
    w.harness.voiceAsk(sid, 'delegation-1', 'call-1');
    await until(() => w.harness.started.length === 1, 'the provider work turn');
    const queued = await lookup(w, 1);
    const mark = callMark(w, sid);

    // The host ends the lookup and then its receipt is lost: the client has the end, and says only that the stop is unconfirmed.
    w.tap.dropNext('jarvis.live.control.result');
    const dropped = w.tap.dropped;
    const sent = w.tap.sent.length;
    const pending = w.transport.stopRetained(queued);
    await until(() => w.tap.dropped === dropped + 1, 'the receipt to be lost');
    const requestId = w.tap.sent[sent]!.requestId;
    expect(w.tap.sent.slice(sent)).toEqual([{ type: 'jarvis.live.stop', jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch: 1, requestId, target: { kind: 'retained_work', epoch: 1, callId: queued } }]);
    expect(works(w).at(-1)).toEqual({ type: 'live.work', phase: 'finished', callId: queued, outcome: 'stopped' });
    w.clock.advance(5000);
    expect(await pending).toEqual({ status: 'unconfirmed' });

    // SIMULATED: the receipt and an answer arrive late, and Dan presses Stop on the lookup again. None of it is about anything running.
    const published = works(w).length;
    const staleBefore = w.transport.state().staleDropped;
    w.tap.inject({ type: 'jarvis.live.control.result', for: 'jarvis.live.stop', requestId, result: { status: 'applied', stoppedCallIds: [queued], receipt: { scope: 'work', workTouched: true, calls: [{ epoch: 1, callId: queued, tool: 'ask_jarvis', effect: 'never_started' }] } }, jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch: 1 });
    w.tap.inject({ type: 'jarvis.live.work.finished', callId: queued, outcome: 'answered', jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch: 1 });
    expect({ published: works(w).length - published, stale: w.transport.state().staleDropped - staleBefore }).toEqual({ published: 0, stale: 1 });
    const after = w.tap.sent.length;
    expect(await w.transport.stopRetained(queued)).toEqual({ status: 'rejected', reason: 'unknown_work', local: true });
    expect(w.tap.sent.length).toBe(after);
    expect(w.transport.state()).toMatchObject({ lookups: [], retained: [] });

    // The lookup is over, so a separate all_work names only the provider call that still runs.
    const all = await w.transport.stop({ kind: 'all_work' });
    expect(all).toEqual({ status: 'applied', stoppedCallIds: ['call-1'], receipt: { scope: 'work', workTouched: true, calls: [{ callId: 'call-1', delegationId: 'delegation-1', tool: 'ask_jarvis', effect: 'unconfirmed' }] } });
    expect(works(w).filter(event => event.phase === 'finished').map(event => [event.callId, event.outcome])).toEqual([[queued, 'stopped'], ['call-1', 'stopped']]);
    expectCallUntouched(w, sid, mark);
    expectNoAuthority(w, all);
  }, TEST_MS);

  it('refuses a lookup identity that is malformed, names neither a delegation nor a typed call id, or is not the running lookup\'s: nothing is published or listed, and the real finish still ends it once', async () => {
    const w = await world();
    const { sid, grant } = await enterLive(w);
    w.harness.voiceAsk(sid, 'delegation-1', 'call-1');
    await until(() => w.harness.started.length === 1, 'the provider work turn');
    const a = await lookup(w, 1);
    const own = { jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch: 1 };
    const snapshot = () => JSON.stringify({ events: w.events, state: w.transport.state() });
    // SIMULATED host frames. Each is one the real host never sends; the client must not act on it or count it as anything.
    const ignored = (frame: Frame) => {
      const before = snapshot();
      w.tap.inject(frame);
      expect(snapshot(), JSON.stringify(frame)).toBe(before);
    };
    const started = (callId: string, extra: Frame = {}) => ({ type: 'jarvis.live.work.started', callId, tool: 'ask_jarvis', ...own, ...extra });
    const finished = (callId: string, extra: Frame = {}) => ({ type: 'jarvis.live.work.finished', callId, outcome: 'answered', ...own, ...extra });
    ignored(started('call-90'));
    ignored(started('typed_90', { delegationId: '' }));
    ignored(started('typed_90', { delegationId: null }));
    ignored(started('typed_a b'));
    ignored(started('typed_'));
    ignored(started(`typed_${'x'.repeat(123)}`));
    ignored(finished('call-1'));
    // A failed outcome belongs to a lookup alone: a provider call is never reported as failed.
    ignored(finished('call-1', { outcome: 'failed', delegationId: 'delegation-1' }));
    ignored({ type: 'jarvis.live.session.resumed', retained: [{ epoch: 1, callId: 'typed_92', tool: 'ask_jarvis' }], ...own });
    const twice = { epoch: 1, callId: 'call-91', delegationId: 'delegation-91', tool: 'ask_jarvis' };
    ignored({ type: 'jarvis.live.session.resumed', retained: [twice, twice], ...own, epoch: 2 });
    ignored({ type: 'jarvis.live.session.resumed', retained: [{ epoch: 1, callId: a, tool: 'ask_jarvis' }, { epoch: 1, callId: a, tool: 'ask_jarvis' }], ...own, epoch: 2 });
    expect(w.transport.state()).toMatchObject({ lookups: [a], retained: [], stopped: [], staleDropped: 0, effectsRejected: 0 });

    // SIMULATED, and decoded but not about this call's lookup: counted and never published.
    const published = works(w).length;
    w.tap.inject(finished('typed_91'));
    w.tap.inject(started(a));
    w.tap.inject(finished(a, { grantId: 'another-grant' }));
    w.tap.inject(finished(a, { jarvisSessionId: 'another-session' }));
    w.tap.inject({ type: 'jarvis.live.work.effect', callId: a, effect: 'device_stopped', receiptId: 'receipt-9', ...own });
    expect(works(w).length).toBe(published);
    expect(w.transport.state()).toMatchObject({ lookups: [a], retained: [], stopped: [], staleDropped: 4, effectsRejected: 1 });

    // The real finish of the lookup still ends it, and a second one is not another end.
    w.harness.held.get('call-1')!('Done.');
    await until(() => w.harness.started.length === 2, 'the lookup to run');
    w.harness.held.get(a)!('Your next meeting is at ten.');
    await until(() => w.transport.state().lookups.length === 0, 'the lookup to finish');
    expect(works(w).slice(published)).toEqual([
      { type: 'live.work', phase: 'finished', callId: 'call-1', delegationId: 'delegation-1', outcome: 'answered' },
      { type: 'live.work', phase: 'finished', callId: a, outcome: 'answered' },
    ]);
    w.tap.inject(w.tap.received.find(frame => frame.type === 'jarvis.live.work.finished' && frame.callId === a)!);
    expect(works(w).length).toBe(published + 2);
    expect(w.transport.state().staleDropped).toBe(5);
    expectNoAuthority(w);
  }, TEST_MS);

  it('judges a stop receipt against the lookup that was named: another lookup, another epoch, a second call, a call with no epoch or a line of another executor never confirms it, and a call id listed twice is never stopped', async () => {
    // The executor ignores the cancel (the host's own tests for a turn that ignores its abort do the same), so the lane stays held by the lookup that was stopped and no queued lookup ever starts.
    const w = await world({ cancelEndsTurn: false });
    const { sid, grant } = await enterLive(w);
    w.harness.voiceAsk(sid, 'delegation-1', 'call-1');
    await until(() => w.harness.started.length === 1, 'the provider work turn');
    const ids: string[] = [];
    for (let n = 1; n <= 6; n += 1) ids.push(await lookup(w, n));
    const [a, b, c, d, e, f] = ids as [string, string, string, string, string, string];
    w.harness.held.get('call-1')!('Done.');
    await until(() => w.harness.started.length === 2, 'the first lookup to run');
    expect(await w.transport.offer(offerSdp(2))).toMatchObject({ status: 'ready' });
    await until(() => w.events.some(event => event.type === 'live.session.resumed'), 'the resumed frame');
    expect(w.transport.state().lookups).toEqual(ids);
    const mark = callMark(w, sid);

    // SIMULATED: the host's own receipt is lost and a forged one arrives under the real request id. Only the lookup's own end (`work.finished`) is a fact the host sent.
    const forged = async (callId: string, result: Frame) => {
      const dropped = w.tap.dropped;
      const sent = w.tap.sent.length;
      w.tap.dropNext('jarvis.live.control.result');
      const pending = w.transport.stopRetained(callId);
      await until(() => w.tap.dropped === dropped + 1, 'the real receipt to be lost');
      const { requestId, jarvisSessionId, grantId, epoch } = w.tap.sent[sent]!;
      expect(w.tap.sent[sent]).toMatchObject({ target: { kind: 'retained_work', epoch: 1, callId }, epoch: 2 });
      w.tap.inject({ type: 'jarvis.live.control.result', for: 'jarvis.live.stop', requestId, result, jarvisSessionId, grantId, epoch });
      return { pending };
    };
    const call = (callId: string, over: Frame = {}) => ({ epoch: 1, callId, tool: 'ask_jarvis', effect: 'never_started', ...over });
    const receipt = (callId: string, ...calls: Frame[]) => ({ status: 'applied', stoppedCallIds: [callId], receipt: { scope: 'work', workTouched: true, calls } });
    const mismatch = { status: 'unconfirmed', reason: 'receipt_mismatch' };
    const { epoch: _epoch, ...noEpoch } = call(d);

    expect(await (await forged(a, receipt(a, call(f)))).pending).toEqual(mismatch);
    expect(await (await forged(b, receipt(b, call(b, { epoch: 2 })))).pending).toEqual(mismatch);
    expect(await (await forged(c, receipt(c, call(c), call('call-1', { delegationId: 'delegation-1', effect: 'unconfirmed' })))).pending).toEqual(mismatch);
    // A malformed receipt is not a receipt: the control is unconfirmed after its wait. A line that names a delegation is a valid receipt, but it is the PROVIDER's line for that call id,
    // not the lookup that was named, so it never confirms it.
    const lostNoEpoch = (await forged(d, receipt(d, noEpoch))).pending;
    const otherExecutor = (await forged(e, receipt(e, call(e, { delegationId: 'delegation-9' })))).pending;
    w.clock.advance(5000);
    expect(await lostNoEpoch).toEqual({ status: 'unconfirmed' });
    expect(await otherExecutor).toEqual(mismatch);
    // The host did stop each one and said so with its own finish; the forged receipts neither ended nor kept any other lookup.
    expect(works(w).filter(event => event.phase === 'finished').map(event => [event.callId, event.outcome])).toEqual([['call-1', 'answered'], [a, 'stopped'], [b, 'stopped'], [c, 'stopped'], [d, 'stopped'], [e, 'stopped']]);
    expect(w.transport.state()).toMatchObject({ lookups: [f], stopped: [] });
    expect(w.harness.started.length).toBe(2);

    // SIMULATED: one provider call id listed under two epochs is ambiguous, so a stop by that name is refused here and nothing is sent.
    const twice = (epoch: number) => ({ epoch, callId: 'call-7', delegationId: 'delegation-7', tool: 'ask_jarvis' });
    // The list is complete for the grant, so it names the lookup that is still waiting too.
    w.tap.inject({ type: 'jarvis.live.session.resumed', retained: [twice(1), twice(2), { epoch: 1, callId: f, tool: 'ask_jarvis' }], jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch: 2 });
    const sent = w.tap.sent.length;
    expect(await w.transport.stopRetained('call-7')).toEqual({ status: 'rejected', reason: 'ambiguous', local: true });
    expect(w.tap.sent.length).toBe(sent);

    // The real stop of the last lookup is the one receipt that names exactly it.
    expect(await w.transport.stopRetained(f)).toEqual({ status: 'applied', stoppedCallIds: [f], receipt: { scope: 'work', workTouched: true, calls: [{ callId: f, tool: 'ask_jarvis', effect: 'never_started' }] } });
    expect(w.transport.state()).toMatchObject({ lookups: [], stopped: [] });
    expectCallUntouched(w, sid, mark);
    expectNoAuthority(w);
  }, TEST_MS);

  // The broker lets a provider call and a lookup share an epoch and a call id: the delegation the frame carries is the only thing that tells them apart.
  async function sharedId() {
    const w = await world();
    const { sid, grant } = await enterLive(w);
    const shared = await lookup(w, 1);
    await until(() => w.harness.started.length === 1, 'the lookup to run');
    w.harness.voiceAsk(sid, 'delegation-s', shared);
    await until(() => works(w).some(event => event.delegationId === 'delegation-s'), 'the provider call with the shared id');
    expect(await w.transport.offer(offerSdp(2))).toMatchObject({ status: 'ready' });
    await until(() => w.events.some(event => event.type === 'live.session.resumed'), 'the resumed frame');
    return { w, sid, grant, shared };
  }

  it('a lookup and a provider call that share an epoch and call id stay two pieces of work: both are announced and listed under their own executor, and a named stop on that id is never a success', async () => {
    const { w, sid, shared } = await sharedId();
    // Each start carries its own identity: the lookup has no delegation, the provider call has one, and neither is the other because the call id matches.
    expect(works(w).filter(event => event.callId === shared)).toEqual([
      { type: 'live.work', phase: 'started', callId: shared, tool: 'ask_jarvis' },
      { type: 'live.work', phase: 'started', callId: shared, delegationId: 'delegation-s', tool: 'ask_jarvis' },
    ]);
    // REAL: the host lists both after the reconnect, under the epoch each began in.
    expect(w.tap.received.find(frame => frame.type === 'jarvis.live.session.resumed')).toMatchObject({ epoch: 2, retained: expect.arrayContaining([expect.objectContaining({ epoch: 1, callId: shared, tool: 'ask_jarvis' }), expect.objectContaining({ epoch: 1, callId: shared, delegationId: 'delegation-s', tool: 'ask_jarvis' })]) });
    expect(w.events.find(event => event.type === 'live.session.resumed')).toMatchObject({ retained: expect.arrayContaining([{ callId: shared, tool: 'ask_jarvis' }, { callId: shared, delegationId: 'delegation-s', tool: 'ask_jarvis' }]) });
    expect(w.transport.state()).toMatchObject({ lookups: [shared], retained: [shared] });

    // The wire target names an epoch and a call id and no executor, so the client cannot tell which was meant: it refuses, sends nothing, and counts nothing as stopped.
    const mark = callMark(w, sid);
    const sent = w.tap.sent.length;
    expect(await w.transport.stopRetained(shared)).toEqual({ status: 'rejected', reason: 'ambiguous', local: true });
    expect(w.tap.sent.length).toBe(sent);
    expect(works(w).filter(event => event.phase === 'finished')).toEqual([]);
    expect(w.transport.state()).toMatchObject({ lookups: [shared], retained: [shared], stopped: [] });
    expect(w.harness.started[0]!.signal.aborted).toBe(false);
    expectCallUntouched(w, sid, mark);
    expectNoAuthority(w);
  }, TEST_MS);

  it('a separate all_work stops a lookup and a provider call that share an epoch and call id once, keeps both receipt lines, and finishes each under its own identity', async () => {
    const { w, sid, grant, shared } = await sharedId();
    const mark = callMark(w, sid);
    const all = await w.transport.stop({ kind: 'all_work' });
    // REAL: the id is listed once, but both lines are kept: the provider call was queued behind the lookup (never started), the lookup had started (unconfirmed).
    expect(all).toMatchObject({ status: 'applied', stoppedCallIds: [shared], receipt: { scope: 'work', workTouched: true } });
    const calls = (all as { receipt: { calls: Frame[] } }).receipt.calls;
    expect(calls).toHaveLength(2);
    expect(calls).toEqual(expect.arrayContaining([
      { callId: shared, delegationId: 'delegation-s', tool: 'ask_jarvis', effect: 'never_started' },
      { callId: shared, tool: 'ask_jarvis', effect: 'unconfirmed' },
    ]));
    expect(works(w).filter(event => event.phase === 'finished')).toEqual(expect.arrayContaining([
      { type: 'live.work', phase: 'finished', callId: shared, delegationId: 'delegation-s', outcome: 'stopped', retained: true },
      { type: 'live.work', phase: 'finished', callId: shared, outcome: 'stopped', retained: true },
    ]));
    expect(works(w).filter(event => event.phase === 'finished')).toHaveLength(2);
    expect(w.transport.state()).toMatchObject({ lookups: [], retained: [], stopped: [] });
    // SIMULATED: a second finish shaped as the lookup's is about nothing that is running, and it is not the provider call's finish either.
    const published = works(w).length;
    const stale = w.transport.state().staleDropped;
    w.tap.inject({ type: 'jarvis.live.work.finished', callId: shared, outcome: 'answered', jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch: 1 });
    expect({ published: works(w).length - published, stale: w.transport.state().staleDropped - stale }).toEqual({ published: 0, stale: 1 });
    expectAudioUntouched(w, sid, mark);
    expectNoAuthority(w, all);
  }, TEST_MS);

  it('a failed lookup is one brief notice that claims nothing and suggests nothing, and the call and the next lookup stay usable', async () => {
    const w = await world();
    const { sid } = await enterLive(w);
    const mark = callMark(w, sid);
    // REAL: the host's work executor throws, so the lookup ends `failed` with no `reply.unavailable` (that frame is for a timeout alone).
    w.harness.failNextRun();
    const receipt = await w.trial.sendText(id(1), 'Question 1?');
    expect(receipt).toMatchObject({ status: 'accepted' });
    const failed = `typed_${(receipt as { messageId: string }).messageId}`;
    await until(() => works(w).some(event => event.phase === 'finished' && event.callId === failed), 'the failed finish');
    expect(works(w).filter(event => event.callId === failed)).toEqual([
      { type: 'live.work', phase: 'started', callId: failed, tool: 'ask_jarvis' },
      { type: 'live.work', phase: 'finished', callId: failed, outcome: 'failed' },
    ]);
    expect(w.tap.received.some(frame => frame.type === 'jarvis.voice.reply.unavailable')).toBe(false);
    const notices = w.events.filter(event => event.type === 'live.notice');
    expect(notices).toEqual([{ type: 'live.notice', kind: 'failed', callId: failed }]);
    // Failed says the lookup did not succeed. It says nothing about an effect, tells no one to retry, and is not an effect: no effect frame and no saved reply stand behind it.
    expect(JSON.stringify([notices, works(w)])).not.toMatch(/retry|again|nothing changed|unchanged|did not happen|sent|delivered|heard|spoken/iu);
    expect(works(w).some(event => event.phase === 'effect')).toBe(false);
    expect(w.harness.store.messages.filter(message => message.role === 'jarvis')).toEqual([]);
    expect(w.transport.state()).toMatchObject({ lookups: [], retained: [], stopped: [] });

    // The call is usable: the next lookup runs, is answered under its own identity, and is no failure.
    const next = await lookup(w, 2);
    w.harness.held.get(next)!('Your next meeting is at ten.');
    await until(() => w.transport.state().lookups.length === 0, 'the next lookup to finish');
    expect(works(w).at(-1)).toEqual({ type: 'live.work', phase: 'finished', callId: next, outcome: 'answered' });
    expect(w.events.filter(event => event.type === 'live.notice')).toHaveLength(1);
    expect({ ...callMark(w, sid), frames: 0 }).toEqual({ ...mark, frames: 0 });
    expect(w.transport.state()).toMatchObject({ phase: 'live', bound: true });
    expectNoAuthority(w);
  }, TEST_MS);

  it('a timeout is one notice whichever of its two frames comes first, and an abandoned lookup, a deliberate stop or an answer is none', async () => {
    const w = await world();
    const { sid, grant } = await enterLive(w);
    const [a, b, c, d] = [await lookup(w, 1), await lookup(w, 2), await lookup(w, 3), await lookup(w, 4)] as [string, string, string, string];
    const own = { jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch: 1 };
    const finish = (callId: string, outcome: string) => ({ type: 'jarvis.live.work.finished', callId, outcome, ...own });
    const unavailable = (callId: string) => ({ type: 'jarvis.voice.reply.unavailable', messageId: callId.slice('typed_'.length), reason: 'timeout' });
    const told = () => w.events.filter(event => event.type === 'live.notice' || event.type === 'jarvis.voice.reply.unavailable');
    const mark = callMark(w, sid);

    // SIMULATED: the host's timeout sends `work.finished failed` and `reply.unavailable` for the one message, in either order. The first is the notice and the second is nothing.
    w.tap.inject(finish(a, 'failed'));
    w.tap.inject(unavailable(a));
    w.tap.inject(unavailable(b));
    w.tap.inject(finish(b, 'failed'));
    expect(told()).toEqual([{ type: 'live.notice', kind: 'failed', callId: a }, { type: 'jarvis.voice.reply.unavailable', messageId: b.slice('typed_'.length), reason: 'timeout' }]);
    // Both lookups still ended, once each.
    expect(works(w).filter(event => event.phase === 'finished')).toEqual([
      { type: 'live.work', phase: 'finished', callId: a, outcome: 'failed' },
      { type: 'live.work', phase: 'finished', callId: b, outcome: 'failed' },
    ]);
    // A repeat of either, or a `reply.unavailable` for a message this socket never accepted, is nothing.
    w.tap.inject(finish(a, 'failed'));
    w.tap.inject(unavailable(b));
    w.tap.inject({ ...unavailable(a), messageId: 'never-accepted' });
    expect(told()).toHaveLength(2);

    // SIMULATED: the broker's `reply.unavailable{reason:"ambiguous"}` for press C (its answer finished, its store unconfirmed) arrives after D was accepted. It keeps its reason and
    // its own message, once; a timeout notice for the same press adds none.
    w.tap.inject({ ...unavailable(c), reason: 'ambiguous' });
    w.tap.inject(unavailable(c));
    expect(told().slice(2)).toEqual([{ type: 'jarvis.voice.reply.unavailable', messageId: c.slice('typed_'.length), reason: 'ambiguous' }]);

    // SIMULATED: a lookup the host abandoned or superseded ends `session_ended`, and it is not a failure; REAL: Dan's own stop of a lookup ends `stopped`, and it is not one either.
    w.tap.inject(finish(c, 'session_ended'));
    expect(works(w).at(-1)).toEqual({ type: 'live.work', phase: 'finished', callId: c, outcome: 'session_ended' });
    expect(await w.transport.stopRetained(d)).toMatchObject({ status: 'applied', stoppedCallIds: [d] });
    expect(works(w).at(-1)).toEqual({ type: 'live.work', phase: 'finished', callId: d, outcome: 'stopped' });
    expect(told()).toHaveLength(3);
    expect(w.transport.state()).toMatchObject({ lookups: [], retained: [], stopped: [] });
    expectCallUntouched(w, sid, mark);
    expectNoAuthority(w);
  }, TEST_MS);

  it('a speech stop, a named stop and Stop all give three different results, and only a named stop or Stop all ends any lookup', async () => {
    const w = await world();
    const { sid } = await enterLive(w);
    w.harness.voiceAsk(sid, 'delegation-1', 'call-1');
    await until(() => w.harness.started.length === 1, 'the provider work turn');
    const a = await lookup(w, 1);
    const b = await lookup(w, 2);
    const speech = await w.transport.stop({ kind: 'speech' });
    expect(speech).toMatchObject({ status: 'applied', receipt: { scope: 'playback' } });
    expect(works(w).filter(event => event.phase === 'finished')).toEqual([]);
    expect(w.transport.state()).toMatchObject({ lookups: [a, b], stopped: [] });
    expect(w.harness.started[0]!.signal.aborted).toBe(false);

    const named = await w.transport.stopRetained(a);
    expect(named).toMatchObject({ status: 'applied', stoppedCallIds: [a], receipt: { scope: 'work' } });
    expect(works(w).filter(event => event.phase === 'finished').map(event => [event.callId, event.outcome])).toEqual([[a, 'stopped']]);
    const all = await w.transport.stop({ kind: 'all_work' });
    expect(all).toMatchObject({ status: 'applied', receipt: { scope: 'work' } });
    expect(works(w).filter(event => event.phase === 'finished').map(event => [event.callId, event.outcome]).sort()).toEqual([[a, 'stopped'], [b, 'stopped'], ['call-1', 'stopped']].sort());
    expect(w.events.filter(event => event.type === 'live.notice')).toEqual([]);
    expectNoAuthority(w, speech, named, all);
  }, TEST_MS);

  it('a stop that finds nothing running for one lookup whose finish never came takes it off the running list as unknown and claims nothing else: the press and answer stay, the other lookup runs on, a restart does not revive it and a late exact finish refines it once', async () => {
    const w = await world();
    const { sid, grant } = await enterLive(w);
    const { a, b } = await lostFinish(w, sid);
    const own = { jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch: 1 };
    expect(w.transport.state()).toMatchObject({ lookups: [a, b], unknown: [] });
    const mark = callMark(w, sid);
    const stored = w.harness.store.messages.map(message => message.id);
    expect(w.harness.store.messages.filter(message => message.role === 'jarvis')).toHaveLength(1);
    const sent = w.tap.sent.length;

    const stopped = await w.transport.stopRetained(a);
    expect(w.tap.sent.slice(sent)).toEqual([{ type: 'jarvis.live.stop', ...own, requestId: expect.stringMatching(/^live-\d+$/u), target: { kind: 'retained_work', epoch: 1, callId: a } }]);
    // REAL: the host's own word, from its running list: it has none of it running. That is all it says: no success, failure, stop, delivery or end of motion.
    expect(stopped).toEqual({ status: 'nothing_running' });
    expect(works(w).filter(event => event.callId === a)).toEqual([
      { type: 'live.work', phase: 'started', callId: a, tool: 'ask_jarvis' },
      { type: 'live.work', phase: 'ended', callId: a, outcome: 'unknown' },
    ]);
    expect(Object.keys(works(w).at(-1)!)).toEqual(['type', 'phase', 'callId', 'outcome']);
    expect(w.transport.state()).toMatchObject({ lookups: [b], unknown: [a], retained: [], stopped: [] });
    expect(w.events.filter(event => event.type === 'live.notice')).toEqual([]);
    expect(w.harness.store.messages.map(message => message.id)).toEqual(stored);
    expect(pressRows(w, 1)).toHaveLength(1);
    expectCallUntouched(w, sid, mark);
    // Off the list means no more stops for it: refused here, nothing sent. A start frame for it is a reused id, never the lookup back.
    const after = w.tap.sent.length;
    expect(await w.transport.stopRetained(a)).toEqual({ status: 'rejected', reason: 'unknown_work', local: true });
    expect(w.tap.sent.length).toBe(after);
    const published = works(w).length;
    w.tap.inject({ type: 'jarvis.live.work.started', callId: a, tool: 'ask_jarvis', ...own });
    expect(works(w).length).toBe(published);
    expect(w.transport.state()).toMatchObject({ lookups: [b], unknown: [a] });

    // The other lookup is untouched and finishes under its own identity.
    w.harness.held.get(b)!('Another answer.');
    await until(() => works(w).some(event => event.phase === 'finished' && event.callId === b), 'the other lookup to finish');
    expect(works(w).at(-1)).toEqual({ type: 'live.work', phase: 'finished', callId: b, outcome: 'answered' });

    // SIMULATED: the lost finish arrives late. It refines the unknown outcome once; a second one, and any message about it, are nothing.
    const finish = { type: 'jarvis.live.work.finished', callId: a, outcome: 'answered', ...own };
    w.tap.inject(finish);
    expect(works(w).at(-1)).toEqual({ type: 'live.work', phase: 'finished', callId: a, outcome: 'answered' });
    expect(w.transport.state()).toMatchObject({ lookups: [], unknown: [] });
    const count = works(w).length;
    const stale = w.transport.state().staleDropped;
    w.tap.inject(finish);
    expect({ published: works(w).length - count, stale: w.transport.state().staleDropped - stale }).toEqual({ published: 0, stale: 1 });
    expect(w.events.filter(event => event.type === 'live.notice')).toEqual([]);
    expect(w.transport.state()).toMatchObject({ phase: 'live', bound: true });
    expectNoAuthority(w, stopped);
  }, TEST_MS);

  it('a stop result that is not a fresh, matched nothing_running for that one lookup ends nothing: another request, another control, a duplicate, a lost result, a refused name and a bulk Stop all leave it on the list', async () => {
    const w = await world();
    const { sid, grant } = await enterLive(w);
    const { a, b } = await lostFinish(w, sid);
    const mark = callMark(w, sid);
    const own = { jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch: 1 };
    const nothing = (requestId: string | undefined, extra: Frame = {}) => ({ type: 'jarvis.live.control.result', for: 'jarvis.live.stop', requestId, result: { status: 'nothing_running', ...extra }, ...own });
    const listed = () => expect({ ...w.transport.state(), ended: works(w).filter(event => event.phase === 'ended') }).toMatchObject({ lookups: [a, b], unknown: [], ended: [] });
    const pending = async () => {
      w.tap.dropNext('jarvis.live.control.result');
      const dropped = w.tap.dropped;
      const sent = w.tap.sent.length;
      const result = w.transport.stopRetained(a);
      await until(() => w.tap.dropped === dropped + 1, 'the result to be lost');
      return { result, requestId: w.tap.sent[sent]!.requestId as string };
    };

    // SIMULATED: results the real host never sent for this stop. The result is lost, so a stop is pending; none of these is its answer, and it stays unconfirmed after its wait.
    const first = await pending();
    w.tap.inject(nothing('live-999'));
    w.tap.inject(nothing(undefined));
    w.tap.inject({ ...nothing(first.requestId), for: 'jarvis.live.share' });
    listed();
    w.clock.advance(5000);
    expect(await first.result).toEqual({ status: 'unconfirmed' });
    w.tap.inject(nothing(first.requestId));
    listed();

    // A duplicate is the host repeating an earlier answer, not a fresh one: it is the stop's result and it concludes nothing about the lookup.
    const second = await pending();
    w.tap.inject(nothing(second.requestId, { duplicate: true }));
    expect(await second.result).toEqual({ status: 'nothing_running', duplicate: true });
    listed();

    // A name that is no tracked lookup is refused before the wire, and Stop all is the call's: neither is a word about the lookup that answered.
    const sent = w.tap.sent.length;
    expect(await w.transport.stopRetained('typed_999')).toEqual({ status: 'rejected', reason: 'unknown_work', local: true });
    expect(w.tap.sent.length).toBe(sent);
    const all = await w.transport.stop({ kind: 'all_work' });
    expect(all).toMatchObject({ status: 'applied' });
    await until(() => works(w).some(event => event.phase === 'finished' && event.callId === b), 'the running lookup to be stopped');
    expect(works(w).filter(event => event.phase === 'finished' && event.callId === b)).toEqual([{ type: 'live.work', phase: 'finished', callId: b, outcome: 'stopped' }]);
    expect({ ...w.transport.state(), ended: works(w).filter(event => event.phase === 'ended') }).toMatchObject({ lookups: [a], unknown: [], ended: [] });
    expectCallUntouched(w, sid, mark);
    expectNoAuthority(w, all);
  }, TEST_MS);

  it('a complete resume list names the older lookups still running: one it leaves out is unknown, the ones it names and a lookup of the new epoch stay, a late exact finish refines it once, and a list for another grant or an older epoch changes nothing', async () => {
    const w = await world();
    const { sid, grant } = await enterLive(w);
    const { a, b } = await lostFinish(w, sid);
    expect(await w.transport.offer(offerSdp(2))).toMatchObject({ status: 'ready' });
    await until(() => w.events.some(event => event.type === 'live.session.resumed'), 'the resumed frame');
    const mark = callMark(w, sid);
    // REAL: the host lists only what it still runs, which is `b`: `a` was answered.
    expect(w.tap.received.find(frame => frame.type === 'jarvis.live.session.resumed')).toMatchObject({ epoch: 2, retained: [{ epoch: 1, callId: b }] });
    expect(w.events.find(event => event.type === 'live.session.resumed')).toEqual({ type: 'live.session.resumed', retained: [{ callId: b, tool: 'ask_jarvis' }] });
    expect(works(w).filter(event => event.phase === 'ended')).toEqual([{ type: 'live.work', phase: 'ended', callId: a, outcome: 'unknown' }]);
    expect(w.transport.state()).toMatchObject({ lookups: [b], unknown: [a] });
    expect(w.events.findIndex(event => event.type === 'live.session.resumed')).toBeLessThan(w.events.findIndex(event => event.phase === 'ended'));

    // A lookup of the new epoch is not older work, and a list that is not this call's (another grant, an older epoch) is read for nothing.
    const c = await lookup(w, 3);
    const other = { type: 'jarvis.live.session.resumed', retained: [{ epoch: 1, callId: 'call-x', delegationId: 'delegation-x', tool: 'ask_jarvis' }] };
    w.tap.inject({ ...other, jarvisSessionId: grant.jarvisSessionId, grantId: 'another-grant', epoch: 3 });
    w.tap.inject({ ...other, jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch: 1 });
    expect(w.transport.state()).toMatchObject({ lookups: [b, c], unknown: [a], retained: [] });

    // SIMULATED: a list that names the unknown lookup again does not bring it back, and a list never names the new epoch's lookup (the decoder refuses it).
    const named = (callId: string) => ({ epoch: 1, callId, tool: 'ask_jarvis' });
    const resumed = () => w.events.filter(event => event.type === 'live.session.resumed').length;
    const before = resumed();
    w.tap.inject({ type: 'jarvis.live.session.resumed', retained: [named(a), named(b)], jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch: 2 });
    expect(resumed()).toBe(before + 1);
    expect(w.events.filter(event => event.type === 'live.session.resumed').at(-1)).toEqual({ type: 'live.session.resumed', retained: [{ callId: b, tool: 'ask_jarvis' }] });
    expect(works(w).filter(event => event.phase === 'ended')).toHaveLength(1);
    expect(w.transport.state()).toMatchObject({ lookups: [b, c], unknown: [a] });
    // The late exact finish of the older lookup refines it once, under the epoch it began in; a second one is nothing.
    const finish = { type: 'jarvis.live.work.finished', callId: a, outcome: 'answered', jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch: 1 };
    w.tap.inject(finish);
    expect(works(w).at(-1)).toEqual({ type: 'live.work', phase: 'finished', callId: a, outcome: 'answered', retained: true });
    const count = works(w).length;
    w.tap.inject(finish);
    expect(works(w).length).toBe(count);
    expect(w.transport.state()).toMatchObject({ lookups: [b, c], unknown: [] });
    expect(w.events.filter(event => event.type === 'live.notice')).toEqual([]);
    expectCallUntouched(w, sid, mark);
    expectNoAuthority(w);
  }, TEST_MS);
});

/**
 * A call with one running work turn the host stamped with its call, so the host can carry a device stop for it. `reconnects` new epochs follow the start: the
 * start has settled and the call is on a later epoch, which is when the receipt of a motion that began earlier is hardest to bind. `report` is the device's
 * stop report as the host's own port takes it (always under the epoch the call began in); `frame` is a SIMULATED effect frame the host never sent.
 */
async function motionWorld(reconnects = 0) {
  const w = await world(stamped);
  const { sid, grant } = await enterLive(w);
  w.harness.voiceAsk(sid, 'delegation-1', 'call-1');
  await until(() => w.harness.started.length === 1, 'the work turn');
  await until(() => w.events.some(event => event.type === 'live.work'), 'the work announcement');
  for (let epoch = 2; epoch <= reconnects + 1; epoch += 1) {
    expect(await w.transport.offer(offerSdp(epoch))).toMatchObject({ status: 'ready' });
    await until(() => w.events.filter(event => event.type === 'live.session.resumed').length === epoch - 1, 'the resumed frame');
  }
  const own = { jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId };
  const report = (callId = 'call-1', receiptId = 'receipt-1') => w.harness.stopLinks[0]!.report({ epoch: 1, callId, effect: 'device_stopped', receiptId });
  const frame = (over: Frame = {}): Frame => ({ type: 'jarvis.live.work.effect', delegationId: 'delegation-1', callId: 'call-1', effect: 'device_stopped', receiptId: 'receipt-1', ...own, epoch: 1, ...over });
  const counts = () => { const { effectsRejected, staleDropped, stopped } = w.transport.state(); return { effectsRejected, staleDropped, stopped }; };
  return { w, sid, grant, report, frame, counts };
}

describe('Windows Live client: the device\'s receipt for a stopped motion', () => {
  it.each([0, 1, 2])('a receipt that comes after the start settled and %i reconnect(s) is accepted once under the call\'s original epoch, and no control waits for it', async reconnects => {
    const { w, grant, report, frame, counts } = await motionWorld(reconnects);
    // A start is not a stop, and nothing concluded it yet.
    expect(counts()).toMatchObject({ stopped: [], effectsRejected: 0 });
    expect(report()).toBe('recorded');
    await until(() => effects(w).length === 1, 'the stopped-motion receipt');
    expect(w.tap.received.find(received => received.type === 'jarvis.live.work.effect')).toEqual(frame());
    expect(effects(w)[0]).toEqual({ type: 'live.work', phase: 'effect', callId: 'call-1', delegationId: 'delegation-1', effect: 'device_stopped', receiptId: 'receipt-1', ...(reconnects > 0 ? { retained: true } : {}) });
    expect(counts()).toMatchObject({ stopped: ['call-1'], effectsRejected: 0 });

    // The host answers a second report with duplicate and sends nothing. The same frame, or another receipt for the same call, handed to the client anyway (SIMULATED) is refused.
    expect(report('call-1', 'receipt-2')).toBe('duplicate');
    w.tap.inject(frame());
    w.tap.inject(frame({ receiptId: 'receipt-2' }));
    expect(effects(w)).toHaveLength(1);
    expect(counts()).toMatchObject({ stopped: ['call-1'], effectsRejected: 2 });

    // The device stop is not a cancellation, and Stop and hangup were never waiting for it.
    expect(w.harness.started[0]!.signal.aborted).toBe(false);
    expect((await w.transport.stop({ kind: 'speech' })).status).not.toBe('rejected');
    expect(w.tap.sent.at(-1)).toMatchObject({ type: 'jarvis.live.stop', grantId: grant.grantId, epoch: reconnects + 1 });
    expect(await w.trial.stop()).toMatchObject({ status: 'ended', mode: 'live' });
    await until(() => w.harness.store.ended.length === 1, 'the conversation to end');
    expectNoAuthority(w);
  }, TEST_MS);

  it('evidence that is not about the started motion is refused and counted, never published, and it does not use up the real receipt that follows', async () => {
    const { w, report, frame, counts } = await motionWorld(1);
    // SIMULATED frames the host never sent. On epoch 2, call-1 began at epoch 1 and was named as retained.
    const forgeries: Array<[string, Frame, { effectsRejected: number; staleDropped: number }]> = [
      ['a call that never started, at the current epoch', frame({ callId: 'call-9', epoch: 2 }), { effectsRejected: 1, staleDropped: 0 }],
      ['a call that never started, at an older epoch nobody retained', frame({ callId: 'call-9' }), { effectsRejected: 0, staleDropped: 1 }],
      ['the started call under another delegation', frame({ delegationId: 'delegation-9' }), { effectsRejected: 1, staleDropped: 0 }],
      ['a stop with no receipt', frame({ receiptId: undefined }), { effectsRejected: 1, staleDropped: 0 }],
      ['the started call at an epoch it did not begin in', frame({ epoch: 2 }), { effectsRejected: 1, staleDropped: 0 }],
      ['another grant', frame({ grantId: 'another-grant' }), { effectsRejected: 0, staleDropped: 1 }],
      ['another session', frame({ jarvisSessionId: 'another-session' }), { effectsRejected: 0, staleDropped: 1 }],
    ];
    for (const [name, forged, expected] of forgeries) {
      const before = counts();
      w.tap.inject(forged);
      const after = counts();
      expect({ name, effectsRejected: after.effectsRejected - before.effectsRejected, staleDropped: after.staleDropped - before.staleDropped, stopped: after.stopped }).toEqual({ name, ...expected, stopped: [] });
    }
    expect(effects(w)).toEqual([]);
    expect(report()).toBe('recorded');
    await until(() => effects(w).length === 1, 'the real receipt');
    expect(counts().stopped).toEqual(['call-1']);
    expect(w.harness.started[0]!.signal.aborted).toBe(false);
  }, TEST_MS);

  it('one receipt proves one stop, and the effects that are not a stop are kept and prove nothing', async () => {
    const { w, sid, report, frame, counts } = await motionWorld(0);
    expect(report()).toBe('recorded');
    await until(() => effects(w).length === 1, 'the real receipt');
    w.harness.held.get('call-1')!('Done.');
    w.harness.voiceAsk(sid, 'delegation-2', 'call-2');
    await until(() => w.harness.started.length === 2, 'the second work turn');
    await until(() => w.events.filter(event => event.type === 'live.work' && event.phase === 'started').length === 2, 'the second announcement');

    // SIMULATED frames. The receipt of the first stop is not a second call's stop.
    w.tap.inject(frame({ callId: 'call-2', delegationId: 'delegation-2' }));
    expect(counts()).toMatchObject({ stopped: ['call-1'], effectsRejected: 1 });
    // Another effect is valid and concludes nothing; `device_not_stopped` concludes the call as not stopped, so a stop after it is refused.
    w.tap.inject(frame({ callId: 'call-2', delegationId: 'delegation-2', effect: 'moved', receiptId: undefined }));
    expect(counts()).toMatchObject({ stopped: ['call-1'], effectsRejected: 1 });
    w.tap.inject(frame({ callId: 'call-2', delegationId: 'delegation-2', effect: 'device_not_stopped', receiptId: undefined }));
    expect(counts()).toMatchObject({ stopped: ['call-1'], effectsRejected: 1 });
    w.tap.inject(frame({ callId: 'call-2', delegationId: 'delegation-2', receiptId: 'receipt-2' }));
    expect(counts()).toMatchObject({ stopped: ['call-1'], effectsRejected: 2 });
    expect(effects(w).map(event => [event.callId, event.effect])).toEqual([['call-1', 'device_stopped'], ['call-2', 'moved'], ['call-2', 'device_not_stopped']]);
  }, TEST_MS);

  it('a finish, a cancel, a timeout and a lost socket never prove a Stop; a receipt after a finish is still accepted, and one after a cancel is still judged', async () => {
    const finished = await motionWorld(1);
    finished.w.harness.held.get('call-1')!('Done.');
    await until(() => finished.w.events.some(event => event.type === 'live.work' && event.phase === 'finished'), 'the finish');
    expect(finished.counts()).toMatchObject({ stopped: [], effectsRejected: 0 });
    expect(effects(finished.w)).toEqual([]);
    expect(finished.report()).toBe('recorded');
    await until(() => effects(finished.w).length === 1, 'the receipt after the finish');
    expect(finished.counts()).toMatchObject({ stopped: ['call-1'], effectsRejected: 0 });

    const cancelled = await motionWorld(1);
    expect(await cancelled.w.transport.stopRetained('call-1')).toMatchObject({ status: 'applied' });
    await until(() => cancelled.w.harness.started[0]!.signal.aborted, 'call-1 to be cancelled');
    // SIMULATED: a timeout outcome and a control result that names the call are not a device receipt either.
    cancelled.w.tap.inject({ type: 'jarvis.live.work.finished', delegationId: 'delegation-1', callId: 'call-1', outcome: 'timeout', jarvisSessionId: cancelled.frame().jarvisSessionId, grantId: cancelled.frame().grantId, epoch: 1 });
    cancelled.w.tap.inject({ type: 'jarvis.live.control.result', for: 'jarvis.live.stop', requestId: 'live-99', result: { status: 'applied', stoppedCallIds: ['call-1'] } });
    expect(effects(cancelled.w)).toEqual([]);
    expect(cancelled.counts()).toMatchObject({ stopped: [], effectsRejected: 0 });
    cancelled.w.tap.loseSocket();
    await until(() => cancelled.w.ended.length === 1, 'the call to end');
    expect(cancelled.counts()).toMatchObject({ stopped: [], effectsRejected: 0 });
    expect(effects(cancelled.w)).toEqual([]);

    // A motion that finished BEFORE the reconnect is not listed as retained, so only the start this run saw binds its receipt to the epoch it began in.
    const settled = await motionWorld(0);
    settled.w.harness.held.get('call-1')!('Done.');
    await until(() => settled.w.events.some(event => event.type === 'live.work' && event.phase === 'finished'), 'the finish');
    expect(await settled.w.transport.offer(offerSdp(2))).toMatchObject({ status: 'ready' });
    expect(settled.w.events.filter(event => event.type === 'live.session.resumed').every(event => (event.retained ?? []).length === 0)).toBe(true);
    expect(settled.report()).toBe('recorded');
    await until(() => effects(settled.w).length === 1, 'the receipt after the finish and the reconnect');
    expect(effects(settled.w)[0]).not.toHaveProperty('retained');
    expect(settled.counts()).toMatchObject({ stopped: ['call-1'], effectsRejected: 0 });
    // The same call's receipt at an epoch it did not begin in is still evidence of nothing.
    settled.w.tap.inject(settled.frame({ epoch: 2, receiptId: 'receipt-2' }));
    expect(settled.counts()).toMatchObject({ stopped: ['call-1'], effectsRejected: 1 });
  }, TEST_MS);

  it.each(['revoked', 'replaced'] as const)('evidence that arrives after the call was %s is ignored: the ended call proves nothing and the next call starts with no motion', async reason => {
    const { w, sid, frame, counts } = await motionWorld(0);
    if (reason === 'revoked') w.harness.app.ownerSessionConnections!.closeSession('session-win-1');
    else await enter(w.harness, w.harness.device({ token: windowsToken, path: '/voice/live' }), 2);
    await until(() => w.ended.length === 1, 'the call to end');
    expect(w.ended).toEqual([reason]);
    w.tap.inject(frame());
    await quiet();
    expect(effects(w)).toEqual([]);
    expect(counts()).toMatchObject({ stopped: [], effectsRejected: 0 });
    await until(() => w.harness.closes(sid) === 1, 'session.close at Foundry');

    // The next call is a new grant with a new ledger: the earlier call's frame is about another grant, and the ledger does not know its call.
    const next = await enterLive(w);
    expect(next.grant.grantId).not.toBe(frame().grantId);
    w.tap.inject(frame({ grantId: next.grant.grantId, jarvisSessionId: next.grant.jarvisSessionId, epoch: 1 }));
    w.tap.inject(frame());
    expect(effects(w)).toEqual([]);
    expect(counts()).toMatchObject({ stopped: [], effectsRejected: 1, staleDropped: 1 });
  }, TEST_MS);
});

describe('Windows Live client: History settles only the whole storage binding', () => {
  async function uncertain(w: World, words: string) {
    await enterLive(w);
    w.tap.dropNext(receiptType);
    const first = w.trial.sendText(id(1), words);
    await until(() => danRows(w).length === 1, 'the press to be saved');
    w.clock.advance(receiptWaitMs);
    expect(await first).toEqual({ status: 'unconfirmed' });
    expect(w.trial.doubtIds()).toEqual([id(1)]);
  }

  it('every near miss leaves the press uncertain and sends nothing again; the one stored press with its own id, in any case, settles it as storage and nothing more', async () => {
    const w = await world();
    const words = 'Book the 9:30 train.';
    await uncertain(w, words);
    await until(() => w.harness.started.length === 1, 'the stored press to be dispatched');
    const [base] = page(w).messages;
    const sent = w.tap.sent.length;
    const near: Array<[string, Frame]> = [
      ['the same words with no press fields', { messageId: '1', conversationId: '1', text: words }],
      ['kind turn', { ...base, submissionKind: 'turn' }],
      ['a kind this client does not know', { ...base, submissionKind: 'dictation' }],
      ['another conversation', { ...base, conversationId: '2' }],
      ['no source turn', { ...base, sourceTurnId: undefined }],
      ['no message id', { ...base, messageId: undefined }],
      ['another press with the same words', { ...base, messageId: '9', submissionId: id(9), sourceTurnId: '9' }],
    ];
    for (const [name, row] of near) expect({ name, verdicts: w.trial.settleFromHistory({ owner: ownerId, messages: [row] }) }).toEqual({ name, verdicts: notFound(id(1)) });
    expect(w.trial.settleFromHistory({ owner: 'another-owner', messages: [base] })).toEqual(notFound(id(1)));
    expect(w.trial.settleFromHistory({ owner: ownerId, messages: [] })).toEqual(notFound(id(1)));
    expect(w.trial.settleFromHistory({ owner: ownerId, messages: [{ ...base, text: 'Book the 10:30 train.' }] })).toEqual([{ id: id(1), status: 'conflict', messageId: '1' }]);
    expect(w.trial.settleFromHistory({ owner: ownerId, messages: [base, { ...base, messageId: '7', sourceTurnId: '7' }] })).toEqual([{ id: id(1), status: 'ambiguous' }]);
    expect(w.trial.doubtIds()).toEqual([id(1)]);
    expect(w.tap.sent).toHaveLength(sent);

    expect(w.trial.settleFromHistory({ owner: ownerId, messages: [{ ...base, submissionId: id(1).toUpperCase() }] })).toEqual([{ id: id(1), status: 'saved', messageId: '1' }]);
    expect(w.trial.doubtIds()).toEqual([]);
    // Stored is all it says: nothing was sent, dispatched again, injected or spoken because History said so.
    expect(w.tap.sent).toHaveLength(sent);
    expect(w.harness.started).toHaveLength(1);
    expect(commentary(w, w.harness.sid())).toBe(0);
    expectNoAuthority(w);
  }, TEST_MS);

  it('a main process that cannot name the account settles nothing from History', async () => {
    const w = await world({}, { token: windowsToken });
    await uncertain(w, 'Book the 9:30 train.');
    expect(w.trial.settleFromHistory(page(w))).toEqual(notFound(id(1)));
    expect(w.trial.doubtIds()).toEqual([id(1)]);
  }, TEST_MS);
});

describe('Windows Live client: a lost socket, a revoked session and a stopping host', () => {
  it('a lost socket ends the call: the work and the session stop, nothing reconnects, the host keeps the conversation open until the next Start, and the typed message in flight is unknown, not lost; a repeat Start is a new call that ends the kept conversation', async () => {
    const w = await world();
    const { sid } = await enterLive(w);
    w.harness.voiceAsk(sid, 'delegation-1', 'call-1');
    await until(() => w.harness.started.length === 1, 'the work turn');
    w.tap.dropNext(receiptType);
    const pending = w.trial.sendText(id(1), 'Open the second tab.');
    await until(() => pressRows(w, 1).length === 1, 'the press to be saved');
    w.tap.loseSocket();
    expect(await pending).toEqual({ status: 'unconfirmed' });
    await expectEnded(w, sid, 'disconnected', { retained: true });
    await until(() => w.harness.started.every(run => run.signal.aborted), 'the work to be stopped');
    expect(w.trial.doubtIds()).toEqual([id(1)]);
    expect(w.transport.doubtIds()).toEqual([id(1)]);
    // The row is in storage; nothing says it was heard.
    expect(pressRows(w, 1)).toHaveLength(1);

    // A deliberate repeat Start is a new call, never a return: the offer names no conversation, and the new call is what ends the kept one.
    const sentBefore = w.tap.sent.length;
    await enterLive(w);
    expect(w.tap.sent.slice(sentBefore)).toEqual([{ type: 'jarvis.live.offer', sdp: expect.stringContaining('v=0') }]);
    expect(w.harness.store.created).toHaveLength(2);
    expect(w.harness.store.ended).toEqual([{ id: '1', usage: { allowWallClockFallback: false } }]);
    expect(w.realtime.start).not.toHaveBeenCalled();
  }, TEST_MS);

  it('a lost socket keeps Dan\'s correction in doubt and his newer draft: the next socket is another conversation under a new grant, the correction keeps its identity and a retry resends only that very press, the draft goes out as its own press, and nothing of the old call carries over', async () => {
    const w = await world();
    const composer = composerFor(w, 1);
    const first = await enterLive(w);
    const correction = 'Make it the 10:15 train.';
    const newer = 'Make it the 10:15 train, window seat.';
    composer.edit(correction);
    w.tap.dropNext(receiptType);
    const pending = composer.send();
    await until(() => pressRows(w, 1).length === 1, 'the correction to be saved');
    composer.edit(newer);
    w.tap.loseSocket();
    expect(await pending).toMatchObject({ status: 'unconfirmed' });
    await expectEnded(w, first.sid, 'disconnected', { retained: true });
    composer.callEnded();
    // The correction is unknown, never lost: its id, words, owner and conversation are the first call's. The newer edit is still the draft and was not sent.
    expect(composer.state()).toMatchObject({ draft: newer, held: undefined });
    expect(w.trial.doubtIds()).toEqual([id(1)]);
    expect(w.transport.doubtIds()).toEqual([id(1)]);
    const stored = (message: (typeof w.harness.store.messages)[number]) => [message.sessionId, message.submission?.owner, message.submission?.id, message.submission?.kind, message.text];
    expect(danRows(w).map(stored)).toEqual([[first.grant.jarvisSessionId, ownerId.toLowerCase(), id(1), 'voice', correction]]);

    // Between the calls no control leaves on the dead binding.
    const sentBefore = w.tap.sent.length;
    expect(await w.transport.stop({ kind: 'speech' })).toEqual({ status: 'rejected', reason: 'not_live', local: true });
    expect(await w.transport.share('screen', 'started')).toEqual({ status: 'rejected', reason: 'not_live', local: true });
    expect(w.tap.sent).toHaveLength(sentBefore);

    // A second socket is a new call: another conversation, a new grant, a fresh offer, and nothing replayed on its own.
    expect(w.trial.armed()).toBe(false);
    const second = await enterLive(w);
    const secondFrames = () => w.tap.sent.slice(sentBefore);
    expect(w.tap.connects).toHaveLength(2);
    expect(w.harness.store.created).toHaveLength(2);
    // The first conversation was kept open for a return the client never asks for; the new call is what ended it.
    expect(w.harness.store.ended).toEqual([{ id: '1', usage: { allowWallClockFallback: false } }]);
    expect(second.grant.jarvisSessionId).not.toBe(first.grant.jarvisSessionId);
    expect(second.grant.grantId).not.toBe(first.grant.grantId);
    expect(w.state.versions).toBe(2);
    expect(w.peer.answers).toHaveLength(2);
    w.clock.advance(receiptWaitMs * 4);
    await quiet();
    expect(secondFrames().map(frame => String(frame.type))).toEqual(['jarvis.live.offer']);
    expect(danRows(w)).toHaveLength(1);
    expect(w.trial.doubtIds()).toEqual([id(1)]);
    expect(composer.state()).toMatchObject({ draft: newer, held: undefined, sendState: null });

    // The newer draft is its own press with a new id on the new conversation.
    expect(await composer.send()).toMatchObject({ status: 'accepted', messageId: '2' });
    expect(secondFrames().at(-1)).toEqual({ type: TYPED, clientMessageId: id(2), text: newer });
    expect(composer.state().draft).toBe('');
    // A retry of the correction is the very same frame; the host refuses it for the other conversation, so it is saved once and stays in doubt.
    expect(await w.trial.sendText(id(1), correction)).toEqual({ status: 'unconfirmed' });
    expect(secondFrames().filter(frame => frame.type === TYPED)).toEqual([{ type: TYPED, clientMessageId: id(2), text: newer }, { type: TYPED, clientMessageId: id(1), text: correction }]);
    expect(w.tap.received.filter(frame => frame.type === receiptType && frame.clientMessageId === id(1) && frame.status === 'rejected')).toEqual([{ type: receiptType, clientMessageId: id(1), status: 'rejected', reason: 'conflict' }]);
    expect(danRows(w).map(stored)).toEqual([
      [first.grant.jarvisSessionId, ownerId.toLowerCase(), id(1), 'voice', correction],
      [second.grant.jarvisSessionId, ownerId.toLowerCase(), id(2), 'voice', newer],
    ]);
    expect(w.trial.doubtIds()).toEqual([id(1)]);

    // The old grant does not travel: the client's own controls carry the new one, and a frame or control with the old call's grant or session is dropped or refused.
    const own = { jarvisSessionId: second.grant.jarvisSessionId, grantId: second.grant.grantId };
    expect((await w.transport.stop({ kind: 'speech' })).status).not.toBe('rejected');
    expect(secondFrames().at(-1)).toMatchObject({ type: 'jarvis.live.stop', ...own, epoch: 1 });
    // The host answers a share on its own terms (this call has no video); what matters here is that the frame is the new call's and is sent, not refused locally.
    expect(await w.transport.share('screen', 'started')).not.toMatchObject({ local: true });
    expect(secondFrames().at(-1)).toMatchObject({ type: 'jarvis.live.share', ...own, epoch: 1 });
    expect(JSON.stringify(secondFrames())).not.toContain(first.grant.grantId);
    const dropped = w.transport.state().staleDropped;
    w.tap.inject({ type: 'jarvis.live.state', state: 'degraded', jarvisSessionId: first.grant.jarvisSessionId, grantId: first.grant.grantId, epoch: 1 });
    expect(w.transport.state()).toMatchObject({ phase: 'live', bound: true, staleDropped: dropped + 1 });
    w.tap.forge({ type: 'jarvis.live.stop', ...own, grantId: first.grant.grantId, epoch: 1, target: { kind: 'speech' }, requestId: 'forged-old-grant' });
    w.tap.forge({ type: 'jarvis.live.stop', ...own, jarvisSessionId: first.grant.jarvisSessionId, epoch: 1, target: { kind: 'speech' }, requestId: 'forged-old-session' });
    const refused = (requestId: string) => w.tap.received.find(frame => frame.type === 'jarvis.live.control.result' && frame.requestId === requestId);
    await until(() => refused('forged-old-grant') && refused('forged-old-session'), 'both forged controls to be answered');
    expect([refused('forged-old-grant'), refused('forged-old-session')]).toEqual([
      expect.objectContaining({ result: expect.objectContaining({ reason: 'stale_grant' }) }),
      expect.objectContaining({ result: expect.objectContaining({ reason: 'session_mismatch' }) }),
    ]);
    expect(w.transport.state()).toMatchObject({ phase: 'live', bound: true });

    // History settles the correction only on the first conversation's whole binding; the press moved to the running call never does. Storage, nothing more.
    const dispatched = w.harness.started.length;
    expect(w.trial.settleFromHistory(page(w, row => (row.submissionId === id(1) ? { ...row, conversationId: second.grant.jarvisSessionId } : row)))).toEqual(notFound(id(1)));
    expect(w.trial.doubtIds()).toEqual([id(1)]);
    expect(w.trial.settleFromHistory(page(w))).toEqual([{ id: id(1), status: 'saved', messageId: '1' }]);
    expect(w.trial.doubtIds()).toEqual([]);
    expect(w.harness.started).toHaveLength(dispatched);

    // The arm was spent by the second start: the next start is Realtime, never a third Live socket, and Realtime was never the home of either press.
    expect(await w.trial.stop()).toMatchObject({ status: 'ended', mode: 'live' });
    expect(w.trial.armed()).toBe(false);
    expect(await w.trial.start()).toEqual({ status: 'started', mode: 'realtime' });
    expect(w.tap.connects).toHaveLength(2);
    expect(w.realtime.sendText).not.toHaveBeenCalled();
    expectOnContract(w.tap);
    expectNoAuthority(w);
  }, TEST_MS);

  it.each([
    { reason: 'revoked', act: (w: World) => { w.harness.app.ownerSessionConnections!.closeSession('session-win-1'); } },
    { reason: 'shutdown', act: (w: World) => w.harness.app.close() },
  ])('$reason: the host ends the call, the device stops, nothing reconnects or falls back to Realtime, and the session and conversation are closed', async ({ reason, act }) => {
    const w = await world();
    const { sid } = await enterLive(w);
    await act(w);
    await expectEnded(w, sid, reason);
    expect(w.harness.store.ended).toEqual([{ id: '1', usage: { allowWallClockFallback: false } }]);
    expect(w.harness.service.creates).toHaveLength(1);
  }, TEST_MS);
});

describe('Windows Live client: typed text and the press that is not known to have arrived', () => {
  it('a typed Send is saved on the call\'s own conversation under its press id and nothing more: the save does not dispatch, the answer is a separate message, and nothing says it was heard', async () => {
    const w = await world();
    const { sid, grant } = await enterLive(w);
    const result = await w.trial.sendText(id(1), 'What is next today?');
    expect(result).toEqual({ status: 'accepted', messageId: '1' });
    expect(w.tap.sent.at(-1)).toEqual({ type: TYPED, clientMessageId: id(1), text: 'What is next today?' });
    expect(w.harness.store.messages).toEqual([{ id: '1', sessionId: grant.jarvisSessionId, role: 'dan', text: 'What is next today?', submission: { owner: ownerId.toLowerCase(), id: id(1), kind: 'voice' } }]);
    await until(() => w.harness.started.length === 1, 'the work turn');
    // INJECTION and HEARING stay unknown: nothing was appended to Foundry, and the client holds nothing that says more than "saved".
    expect(commentary(w, sid)).toBe(0);
    w.harness.held.get(w.harness.started[0]!.callId)!('Your next meeting is at ten.');
    await until(() => commentary(w, sid) === 1, 'the answer written to Foundry');
    expect(w.harness.store.messages[1]).toMatchObject({ id: '2', role: 'jarvis', sourceItemId: 'typed-answer:1' });
    expect(Object.keys(result)).toEqual(['status', 'messageId']);
    expect(JSON.stringify([w.events, result])).not.toMatch(/typedReachedLive|played|playback|heard|spoken/u);
    expectOnContract(w.tap);
    expectNoAuthority(w, result);
  }, TEST_MS);

  it.each(['unavailable', 'join_refused'] as const)('a press the store cannot commit (%s) is rejected as unavailable on a call that stays open: nothing is stored, dispatched or pinned, the draft stays, and the same draft goes through once storage takes it', async outcome => {
    const w = await world();
    const noted = vi.spyOn(w.harness.app.workContext, 'noteRequest');
    const composer = composerFor(w, 1);
    const { sid } = await enterLive(w);
    composer.edit('Read me the first paragraph.');
    w.harness.store.failNextPress(outcome);
    expect(await composer.send()).toMatchObject({ status: 'rejected', reason: 'unavailable' });
    // A definitive refusal, not an unknown: the receipt names the press and says why, and the call is still Dan's.
    expect(w.tap.received.filter(frame => frame.type === receiptType)).toEqual([{ type: receiptType, clientMessageId: id(1), status: 'rejected', reason: 'unavailable' }]);
    await quiet();
    expect(w.ended).toEqual([]);
    expect(w.trial.mode()).toBe('live');
    expect(w.trial.doubtIds()).toEqual([]);
    expect(composer.state()).toMatchObject({ draft: 'Read me the first paragraph.', sendState: null, error: rejectionText('unavailable') });
    expect(w.harness.store.messages).toEqual([]);
    expect(w.harness.started).toEqual([]);
    expect(noted).not.toHaveBeenCalled();
    expect(loggedAll(w, 'voice.live_entry.typed_refused', `"outcome":"${outcome}"`)).toBe(1);
    expect(loggedAll(w, 'voice.live_entry.typed_error')).toBe(0);

    // The call is healthy: the same draft goes out as its own press once storage can take it, and runs once.
    expect(await composer.send()).toMatchObject({ status: 'accepted', messageId: '1' });
    await until(() => w.harness.started.length === 1, 'the work turn');
    expect(danRows(w).map(message => message.submission?.id)).toEqual([id(2)]);
    expect(w.harness.started).toHaveLength(1);
    expect(w.ended).toEqual([]);
    expect(w.harness.closes(sid)).toBe(0);
    expectOnContract(w.tap);
  }, TEST_MS);

  it('a press whose receipt is lost stays uncertain when Dan repeats it: the repeat is a second accepted press, the first keeps its row, its id and its doubt, and its own replay is the first receipt', async () => {
    const w = await world();
    const noted = vi.spyOn(w.harness.app.workContext, 'noteRequest');
    await enterLive(w);
    const words = 'Open the second tab.';
    w.tap.dropNext(receiptType);
    const first = w.trial.sendText(id(1), words);
    await until(() => danRows(w).length === 1, 'the first press to be saved');
    await until(() => w.harness.started.length === 1, 'the first press to be dispatched');
    w.clock.advance(receiptWaitMs);
    expect(await first).toEqual({ status: 'unconfirmed' });
    expect(w.trial.doubtIds()).toEqual([id(1)]);

    // The same words again, a new press: accepted and stored as a second row, queued behind the first on the ask lane; the first press is still the one in doubt.
    expect(await w.trial.sendText(id(2), words)).toEqual({ status: 'accepted', messageId: '2' });
    expect(w.harness.started).toHaveLength(1);
    w.harness.held.get(w.harness.started[0]!.callId)!('Done.');
    await until(() => w.harness.started.length === 2, 'the second press to be dispatched');
    expect(w.trial.doubtIds()).toEqual([id(1)]);
    expect(danRows(w).map(message => message.submission?.id)).toEqual([id(1), id(2)]);
    // The second press stored the same words and is a real, bound row, but it is not the first press: History read with only that row leaves the first in doubt.
    const onlySecond = { ...page(w), messages: page(w).messages.filter(row => row.submissionId === id(2)) };
    expect(w.trial.settleFromHistory(onlySecond)).toEqual([{ id: id(1), status: 'not_found' }]);
    expect(w.trial.doubtIds()).toEqual([id(1)]);

    // The first press sent again on the SAME socket with the same words is answered with its own first receipt: no row, no dispatch, no pin.
    const pinned = noted.mock.calls.length;
    expect(await w.trial.sendText(id(1), words)).toEqual({ status: 'accepted', messageId: '1' });
    await quiet();
    expect(danRows(w).map(message => message.id)).toEqual(['1', '2']);
    expect(w.harness.started).toHaveLength(2);
    expect(noted.mock.calls).toHaveLength(pinned);
    // The broker answers its own repeat from memory: the store is not asked again, so no third row is created.
    expect(loggedAll(w, 'voice.live_entry.typed_saved', '"outcome":"created"')).toBe(2);
    expect(w.trial.doubtIds()).toEqual([]);
    expectOnContract(w.tap);
  }, TEST_MS);

  it('a press whose acknowledgement is lost with the call is stored but never dispatched; Dan\'s later edit and a repeat on a new call leave it in doubt, a retry resends only that very press, and only a row with its own id settles it', async () => {
    const w = await world();
    const noted = vi.spyOn(w.harness.app.workContext, 'noteRequest');
    const composer = composerFor(w, 1);
    const words = 'Open the second tab.';
    const first = await enterLive(w);
    composer.edit(words);
    w.harness.store.failNextPress('lost_ack');
    expect(await composer.send()).toMatchObject({ status: 'unconfirmed' });
    await until(() => w.ended.length === 1, 'the call to end');
    expect(w.ended).toEqual(['failed']);
    composer.callEnded();
    expect(composer.state()).toMatchObject({ draft: words, held: undefined });
    // STORAGE has the row; nothing dispatched it, pinned it or answered it, and the client cannot tell.
    expect(danRows(w).map(message => [message.sessionId, message.submission?.id])).toEqual([[first.grant.jarvisSessionId, id(1)]]);
    expect(w.harness.started).toEqual([]);
    expect(noted).not.toHaveBeenCalled();
    expect(w.trial.doubtIds()).toEqual([id(1)]);

    // Dan edits the draft while it is unknown and sends it on a new call: a new id, a new conversation. Then he repeats the first words.
    composer.edit('Open the second tab and the third.');
    const second = await enterLive(w);
    expect(await composer.send()).toMatchObject({ status: 'accepted', messageId: '2' });
    expect(composer.state().draft).toBe('');
    composer.edit(words);
    expect(await composer.send()).toMatchObject({ status: 'accepted', messageId: '3' });
    await until(() => w.harness.started.length === 1, 'the first accepted press to be dispatched');
    w.harness.held.get(w.harness.started[0]!.callId)!('Done.');
    await until(() => w.harness.started.length === 2, 'the second accepted press to be dispatched');
    expect(danRows(w).map(message => [message.sessionId, message.submission?.id])).toEqual([
      [first.grant.jarvisSessionId, id(1)], [second.grant.jarvisSessionId, id(2)], [second.grant.jarvisSessionId, id(3)],
    ]);
    expect(w.trial.doubtIds()).toEqual([id(1)]);

    // A retry on another call resends the very frame under the same id. The host refuses it as a conflict and the call stays open; the client keeps it unknown.
    const sent = w.tap.sent.length;
    expect(await w.trial.sendText(id(1), words)).toEqual({ status: 'unconfirmed' });
    expect(w.tap.sent.slice(sent)).toEqual([{ type: TYPED, clientMessageId: id(1), text: words }]);
    expect(w.tap.received.filter(frame => frame.type === receiptType && frame.clientMessageId === id(1))).toEqual([{ type: receiptType, clientMessageId: id(1), status: 'rejected', reason: 'conflict' }]);
    await quiet();
    // The refusal is on the call that is running now, and that call is still Dan's.
    expect(w.ended).toEqual(['failed']);
    expect(w.trial.mode()).toBe('live');
    expect(loggedAll(w, 'voice.live_entry.typed_refused', '"outcome":"conflict"', '"reason":"conversation"')).toBe(1);
    expect(danRows(w)).toHaveLength(3);
    expect(w.harness.started).toHaveLength(2);

    // History settles it only on the whole storage binding (a04ce632a). A row with no press fields, the same words in another press and the press moved to the
    // call that is running now never do; a settled press is stored, not dispatched and not heard.
    const bare = (row: Frame) => ({ messageId: row.messageId, conversationId: row.conversationId, text: row.text });
    expect(w.trial.settleFromHistory(page(w, row => (row.submissionId === id(1) ? bare(row) : row)))).toEqual(notFound(id(1)));
    expect(w.trial.settleFromHistory(page(w, row => (row.submissionId === id(1) ? { ...row, conversationId: second.grant.jarvisSessionId } : row)))).toEqual(notFound(id(1)));
    expect(w.trial.doubtIds()).toEqual([id(1)]);
    expect(w.trial.settleFromHistory(page(w))).toEqual([{ id: id(1), status: 'saved', messageId: '1' }]);
    expect(w.trial.doubtIds()).toEqual([]);
    expect(w.harness.started).toHaveLength(2);
    expectOnContract(w.tap);
  }, TEST_MS);
});

describe('Windows Live client: switching Voice providers and falling back', () => {
  it('a message in doubt stays with the provider that has it: the other refuses it, a fresh message goes through, and an unarmed start is Realtime without opening Live', async () => {
    const w = await world();
    expect(await w.trial.start()).toEqual({ status: 'started', mode: 'realtime' });
    expect(w.realtime.start).toHaveBeenCalledTimes(1);
    expect(w.tap.connects).toEqual([]);
    expect(w.harness.store.created).toEqual([]);

    w.realtime.sendText.mockResolvedValueOnce({ status: 'unconfirmed' });
    expect(await w.trial.sendText(id(1), 'Hello')).toEqual({ status: 'unconfirmed' });
    expect(await w.trial.switchTo('live')).toEqual({ ended: { status: 'ended', mode: 'realtime' }, started: { status: 'started', mode: 'live', video: false } });
    await until(() => w.transport.state().typedReady, 'typed ready');
    await expect(w.trial.sendText(id(1), 'Hello')).rejects.toThrow(refusals.unknown);
    expect(w.tap.sent.some(frame => frame.type === TYPED)).toBe(false);
    expect(w.realtime.sendText).toHaveBeenCalledTimes(1);

    w.tap.dropNext(receiptType);
    const pending = w.trial.sendText(id(2), 'Second');
    await until(() => danRows(w).length === 1, 'the press to be saved');
    w.clock.advance(receiptWaitMs);
    expect(await pending).toEqual({ status: 'unconfirmed' });
    const switched = await w.trial.switchTo('realtime');
    expect(switched.ended).toMatchObject({ status: 'ended', mode: 'live' });
    expect(switched.started).toEqual({ status: 'started', mode: 'realtime' });
    await expect(w.trial.sendText(id(2), 'Second')).rejects.toThrow(refusals.unknown);
    expect(w.realtime.sendText).toHaveBeenCalledTimes(1);
    expect(await w.trial.sendText(id(3), 'Third')).toEqual({ status: 'accepted', messageId: 'realtime-1' });
    expect(w.trial.doubtIds()).toEqual([id(1), id(2)]);
    expect(w.realtime.start).toHaveBeenCalledTimes(2);
    expect(danRows(w)).toHaveLength(1);
  }, TEST_MS);

  it('an offer the host cannot use leaves no call, and a host that cannot start Live starts nothing: Realtime is not opened for a Live press and the next ordinary start is Realtime on its own', async () => {
    const w = await world();
    w.state.sdp = () => BAD_SDP;
    w.trial.arm();
    expect(await w.trial.start()).toEqual({ status: 'refused', reason: 'invalid_offer' });
    expect(w.tap.received.find(frame => frame.type === 'jarvis.live.refused')).toEqual({ type: 'jarvis.live.refused', status: 'denied', reason: 'invalid_offer' });
    expect(w.tap.sent.map(frame => String(frame.type))).toEqual(['jarvis.live.offer', 'jarvis.live.end']);
    expect(w.peer.closes).toBe(1);
    expect(w.trial.mode()).toBe('idle');
    expect(w.realtime.start).not.toHaveBeenCalled();
    expect(w.harness.service.creates).toEqual([]);

    w.state.sdp = undefined;
    w.harness.service.failNextAttach(503);
    w.trial.arm();
    expect(await w.trial.start()).toEqual({ status: 'refused', reason: 'sideband_unavailable', unavailable: true });
    expect(w.realtime.start).not.toHaveBeenCalled();
    expect(w.trial.mode()).toBe('idle');
    expect(w.peer.closes).toBe(2);
    expect(w.transport.state().bound).toBe(false);
    const failed = w.harness.sid();
    await until(() => w.harness.closes(failed) === 1, 'the closer\'s session.close');
    w.harness.service.closeSession(failed, 'close_requested');
    await until(() => w.harness.logged('voice.live_entry.orphan_closed') === 1, 'the close to be confirmed');
    // The arm was spent by that start and nothing else is running: End says idle, and the next start is Realtime again, without opening Live.
    const connects = w.tap.connects.length;
    expect(await w.trial.stop()).toEqual({ status: 'idle' });
    expect(await w.trial.start()).toEqual({ status: 'started', mode: 'realtime' });
    expect(w.realtime.start).toHaveBeenCalledTimes(1);
    expect(w.tap.connects).toHaveLength(connects);
  }, TEST_MS);
});

/**
 * The REAL browser panel (electron/panel-browser.mjs) behind a fake WebView2 helper, as tests/panel-browser.test.mjs builds it: the window only records what the panel sends the page, and the helper answers every request and lets
 * the test say what the page reports. SIMULATED: the window and the helper program. The tab model, its grants, its share and close paths and its `onShareChange` are the app's own.
 */
function realPanel(userData: string, onShareChange: () => void) {
  const events: Frame[] = [];
  const helpers: Array<{ written: Array<Record<string, unknown>>; say(message: Frame): void }> = [];
  const window = { isDestroyed: () => false, getContentSize: () => [1000, 700], getNativeWindowHandle: () => Buffer.alloc(8), on() {}, webContents: { send: (_channel: string, value: Frame) => { events.push(value); }, focus() {}, getZoomFactor: () => 1 } };
  const panel = registerPanelBrowser({
    window,
    owns: (event: { sender?: string }) => event.sender === 'owner-window',
    allowed: () => true,
    userData,
    onShareChange,
    ipcMain: { handle: (name: string, fn: (event: unknown, ...args: unknown[]) => unknown) => { ipc.handlers.set(name, fn); } },
    startHost: (options: Frame) => startBrowserHost({ ...options, spawn: () => {
      const child: any = new EventEmitter();
      const written: Array<Record<string, unknown>> = [];
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.kill = () => child.emit('exit', 1);
      child.stdin.on('finish', () => child.emit('exit', 0));
      child.stdin.on('data', lineDecoder((message: Record<string, unknown>) => {
        written.push(message);
        child.stdout.write(`${JSON.stringify({ type: 'reply', id: message.id, ok: true, value: null })}\n`);
      }));
      helpers.push({ written, say: message => child.stdout.write(`${JSON.stringify(message)}\n`) });
      setImmediate(() => child.stdout.write(`${JSON.stringify({ type: 'ready' })}\n`));
      return child;
    } }),
  });
  return { panel, events, helpers };
}

// The trial through the REAL owner service and the REAL preloads. `chain()` registers electron/owner-service.mjs against the fake `electron` above, hands it the trial
// entry exactly as main.mjs does (`liveTrial`), loads preload.cjs and live-trial-preload.cjs as the renderer would, and joins them with one IPC bus. The session is a
// file in a temp userData folder; the host is the real loopback host of `world()`. SIMULATED: the Electron IPC bus, the workspace feed (a stub), a second account (an
// override of the owner port: a real account switch needs a Microsoft sign-in), History (the port returns a page projected from the host's store), and the network
// (every request that is not loopback is answered 204 and recorded, so nothing leaves the machine and a Realtime start would be seen).
async function chain(options: { session?: Frame | null; inject?: boolean; ownHistory?: boolean; world?: Parameters<typeof startHarness>[0]; legacy?: boolean; entry?: HostEntry; revokeShare?: (id: string, grant: string) => void; sharedTab?: (id: string, grant?: string) => unknown; panel?: boolean } = {}) {
  const w = await world(options.world, undefined, undefined, options.legacy ? { windowsContext: undefined, windowsUnshare: undefined } : options.entry);
  feedStub.capture = { lease: 'lease-1', surface: 'desktop' };
  feedStub.resolve = feedStub.grant = undefined;
  feedStub.pruned = 0;
  ipc.handlers.clear();
  ipc.listeners.clear();
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-live-chain-'));
  if (options.session !== null) writeFileSync(join(dir, 'owner-session.dat'), JSON.stringify(options.session ?? { token: windowsToken, name: 'Dan', ownerKey: ownerId }));
  const outbound: string[] = [];
  const served: Array<{ url: string; authorization: string | null }> = [];
  // SIMULATED server: the History route answers with the page it is given (rows named as the route names them) once `route.page` is set. The one-press lookup
  // (/conversation/submissions/{id}) is its own route: it is recorded apart (`looked`, never `outbound`) and is a 404 unless `route.lookups` holds a body for that id.
  const route = { page: undefined as undefined | Frame, lookups: new Map<string, Frame>(), during: undefined as undefined | (() => void) };
  const looked: Array<{ url: string; authorization: string | null }> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (['127.0.0.1', 'localhost'].includes(url.hostname)) return realFetch(input, init);
    if (url.pathname.startsWith('/conversation/submissions/')) {
      looked.push({ url: `${url.pathname}${url.search}`, authorization: new Headers(init?.headers).get('authorization') });
      route.during?.();
      const body = route.lookups.get(url.pathname.split('/').pop()!);
      return body ? new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }) : new Response(null, { status: 404 });
    }
    outbound.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    if (url.pathname === '/conversation/history' && route.page) {
      served.push({ url: `${url.pathname}${url.search}`, authorization: new Headers(init?.headers).get('authorization') });
      return new Response(JSON.stringify({ ...route.page, nextCursor: null }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  // SIMULATED: a Realtime start would open a WebSocket to the backend; that socket is never opened and only recorded, so one that appears is seen. Loopback sockets stay real.
  const realSocket = globalThis.WebSocket;
  const sockets: string[] = [];
  globalThis.WebSocket = class {
    readyState = 0;
    constructor(url: string | URL, options?: unknown) {
      if (['127.0.0.1', 'localhost'].includes(new URL(String(url)).hostname)) return new realSocket(url, options as never) as never;
      sockets.push(new URL(String(url)).pathname);
    }
    addEventListener() {}
    removeEventListener() {}
    send() {}
    close() { this.readyState = 3; }
  } as unknown as typeof WebSocket;

  // The route names a stored message `id` and its conversation `sessionId`; the page helper above speaks the binding's names.
  const asRoute = (rows: Frame[]) => rows.map(({ messageId, conversationId, ...rest }) => ({ ...rest, id: messageId, sessionId: conversationId }));
  const read = { count: 0, rows: (rows: Frame[]) => rows, during: undefined as undefined | (() => void) };
  const history = vi.fn(async () => { read.count += 1; read.during?.(); return { messages: read.rows(asRoute(page(w).messages)) }; });
  let account: Frame | null | undefined;
  const seen: unknown[] = [];
  const inRenderer = new Map<string, Set<(event: unknown, value: unknown) => void>>();
  const send = (channel: string, value: unknown) => { seen.push([channel, value]); for (const listener of inRenderer.get(channel) ?? []) listener({}, value); };
  // `panel` is the REAL browser panel (electron/panel-browser.mjs) behind a fake WebView2 helper: main hands its `sharedContext` and `revokeShare` to the owner service and its share changes to `voiceContextChanged`, exactly as main.mjs does.
  let service: any;
  let ownerPort!: () => Promise<Frame | null>;
  const browser = options.panel ? realPanel(dir, () => service?.voiceContextChanged()) : undefined;
  const revokeShare = options.revokeShare || browser ? (tabId: string, grant: string) => { options.revokeShare?.(tabId, grant); browser?.panel.revokeShare(tabId, grant); } : undefined;
  service = registerOwnerService({
    owns: (event: { sender?: string }) => event.sender === 'owner-window',
    userData: dir,
    send,
    artifacts: { html() {}, clear() {} },
    ...(revokeShare ? { revokeShare } : {}),
    ...(browser ? { sharedTab: browser.panel.sharedContext } : options.sharedTab ? { sharedTab: options.sharedTab } : {}),
    liveTrial: options.inject === false ? undefined : (ports: Frame) => { ownerPort = ports.owner as typeof ownerPort; return registerLiveTrial({ ...ports, after: w.clock.after, transport: { connect: w.tap.connect }, ...(options.ownHistory ? {} : { history }), owner: async () => (account === undefined ? ownerPort() : account) }); },
  });

  const call = async (sender: string, channel: string, ...args: unknown[]) => {
    const handler = ipc.handlers.get(channel);
    try {
      if (!handler) throw new Error(`No handler registered for '${channel}'`);
      const result = await handler({ sender }, ...args);
      seen.push([channel, result]);
      return result;
    } catch (error) {
      seen.push([channel, String(error)]);
      throw new Error(`Error invoking remote method '${channel}': ${error}`);
    }
  };
  const exposed: Record<string, any> = {};
  const electron = {
    contextBridge: { exposeInMainWorld: (name: string, api: unknown) => { exposed[name] = api; } },
    ipcRenderer: {
      invoke: (channel: string, ...args: unknown[]) => call('owner-window', channel, ...args),
      send: (channel: string, ...args: unknown[]) => { ipc.listeners.get(channel)?.({ sender: 'owner-window' }, ...args); },
      on: (channel: string, listener: (event: unknown, value: unknown) => void) => { inRenderer.set(channel, (inRenderer.get(channel) ?? new Set()).add(listener)); },
      removeListener: (channel: string, listener: (event: unknown, value: unknown) => void) => { inRenderer.get(channel)?.delete(listener); },
    },
  };
  const preload = (file: string) => new Function('require', readFileSync(fileURLToPath(new URL(`../../../windows/electron/${file}`, import.meta.url)), 'utf8'))((name: string) => {
    if (name !== 'electron') throw new Error(`a preload asked for ${name}`);
    return electron;
  });
  preload('preload.cjs');
  if (options.inject !== false) {
    preload('live-trial-preload.cjs');
    exposed.jarvisLive.onEvent((event: Frame) => w.events.push(event));
    exposed.jarvisLive.providePeer(w.peer);
  }
  cleanups.push(() => { try { service.close(); } catch { /* the window is gone already */ } try { browser?.panel.shutdown(); } catch { /* the helper is gone already */ } globalThis.fetch = realFetch; globalThis.WebSocket = realSocket; rmSync(dir, { recursive: true, force: true }); });
  return {
    w, win: exposed.jarvisWindow, live: exposed.jarvisLive, exposed, service, call, history, read, seen, outbound, sockets, route, served, looked, asRoute, browser,
    /** The real owner service's own owner port, as the trial receives it, and the path of the saved session file in the temp userData folder. */
    ownerPort: () => ownerPort(), session: join(dir, 'owner-session.dat'),
    /** SIMULATED: the account the owner port reports; undefined is the real session. */
    as(value: Frame | null | undefined) { account = value; },
    foreign: (channel: string, ...args: unknown[]) => call('other-window', channel, ...args),
  };
}
type Chain = Awaited<ReturnType<typeof chain>>;

/** Dan's composer prepares the microphone, then Live starts; each start needs its own fresh intent. Ready is waited for on the renderer's own event stream. */
async function enterChained(c: Chain, n: number) {
  await c.win.prepareMicrophone();
  expect(await c.live.start()).toEqual({ status: 'started', mode: 'live', video: false });
  const sid = c.w.harness.sid();
  await until(() => c.w.harness.service.attached(sid), 'the sideband');
  await until(() => c.w.events.filter(event => event.type === `${TYPED}.ready`).length === n, 'typed ready');
  return { sid, grant: c.w.harness.binds.at(-1)!.grant };
}

/** A correction saved on the host whose receipt never arrives: its outcome is unknown. */
async function lostPress(c: Chain, n: number, text: string) {
  const dropped = c.w.tap.dropped;
  c.w.tap.dropNext(receiptType);
  const pending = c.live.sendText(id(n), text);
  await until(() => pressRows(c.w, n).length === 1, `press ${n} to be saved`);
  await until(() => c.w.tap.dropped === dropped + 1, `the receipt of press ${n} to be lost`);
  c.w.clock.advance(receiptWaitMs);
  expect(await pending).toEqual({ status: 'unconfirmed' });
}

describe('Windows Live trial: the main and preload binding', () => {
  it('keeps every unresolved correction through a lost socket: 17 ids, earliest first and none evicted; the next call is another conversation, a retry of an old press is the same frame and saves nothing twice, and the earliest settles only from History read in main', async () => {
    const c = await chain();
    const { w } = c;
    const first = await enterChained(c, 1);
    const wanted = Array.from({ length: 17 }, (_, index) => id(index + 1));
    for (const [index] of wanted.entries()) await lostPress(c, index + 1, `Correction ${index + 1}.`);
    expect((await c.live.state()).doubts).toEqual(wanted);
    expect(danRows(w)).toHaveLength(17);

    w.tap.loseSocket();
    await until(() => liveEnded(w).length === 1, 'the call to end');
    expect(liveEnded(w)).toEqual([{ type: 'live.ended', reason: 'disconnected' }]);
    expect(await c.live.state()).toMatchObject({ mode: 'idle', doubts: wanted });

    // A second call is another conversation under a new grant and sends one offer and nothing of the first call.
    const before = w.tap.sent.length;
    const second = await enterChained(c, 2);
    expect(second.grant.jarvisSessionId).not.toBe(first.grant.jarvisSessionId);
    expect(await c.live.state()).toMatchObject({ mode: 'live', doubts: wanted });
    w.clock.advance(receiptWaitMs * 4);
    await quiet();
    expect(w.tap.sent.slice(before).map(frame => String(frame.type))).toEqual(['jarvis.live.offer']);
    // The first press, as the old call's screen still holds it, is retried as the same frame and is not saved twice.
    expect(await c.live.sendText(wanted[0]!, 'Correction 1.')).toEqual({ status: 'unconfirmed' });
    expect(w.tap.sent.slice(before).filter(frame => frame.type === TYPED)).toEqual([{ type: TYPED, clientMessageId: wanted[0], text: 'Correction 1.' }]);
    expect(danRows(w)).toHaveLength(17);

    // The earliest settles when History, read by main as Dan, holds its whole binding. The other 16 stay.
    c.read.rows = rows => rows.slice(0, 1);
    expect(await c.live.settleFromHistory()).toEqual({ status: 'read', verdicts: [{ id: wanted[0], status: 'saved', messageId: '1' }, ...notFound(...wanted.slice(1))] });
    expect((await c.live.state()).doubts).toEqual(wanted.slice(1));
    expect(await c.live.forget(wanted[1]!)).toEqual({ forgotten: true });
    expect(await c.live.forget(wanted[1]!)).toEqual({ forgotten: false });
    expect((await c.live.state()).doubts).toEqual(wanted.slice(2));

    // Dan's newer draft goes out as its own press on the new conversation.
    expect(await c.live.sendText(id(18), 'Make it the 10:15 train, window seat.')).toMatchObject({ status: 'accepted' });
    expect(w.tap.sent.at(-1)).toEqual({ type: TYPED, clientMessageId: id(18), text: 'Make it the 10:15 train, window seat.' });
    expect(danRows(w)).toHaveLength(18);
    expect((await c.live.state()).doubts).toEqual(wanted.slice(2));
    expectNoAuthority(w, c.seen);
    expect(JSON.stringify(c.seen)).not.toContain(ownerId);
    expect(c.outbound).toEqual([]);
  }, TEST_MS);

  it('keeps each account\'s corrections apart: another signed-in account sees none, forgets none and reads no History, an account that changes during a read settles nothing, and only a sign-out clears them', async () => {
    const c = await chain();
    await enterChained(c, 1);
    const mine = [id(1), id(2)];
    await lostPress(c, 1, 'Correction 1.');
    await lostPress(c, 2, 'Correction 2.');

    const other = { token: windowsToken, ownerId: 'owner-b' };
    c.as(other);
    expect((await c.live.state()).doubts).toEqual([]);
    expect(await c.live.forget(mine[0]!)).toEqual({ forgotten: false });
    expect(await c.live.settleFromHistory()).toEqual({ status: 'read', verdicts: [] });
    expect(c.history).not.toHaveBeenCalled();
    c.as(undefined);
    expect((await c.live.state()).doubts).toEqual(mine);

    c.read.during = () => c.as(other);
    await expect(c.live.settleFromHistory()).rejects.toThrow(trialRefusals.account);
    c.read.during = undefined;
    c.as(undefined);
    expect((await c.live.state()).doubts).toEqual(mine);

    // Closing the window ends the call and keeps what is in doubt; only a sign-out clears it.
    c.service.close();
    await until(() => liveEnded(c.w).length === 1, 'the call to end');
    expect(await c.live.state()).toMatchObject({ mode: 'idle', doubts: mine });
    await c.win.signOut();
    expect(c.outbound).toEqual(['DELETE /auth/session']);
    c.as({ token: windowsToken, ownerId });
    expect((await c.live.state()).doubts).toEqual([]);
    expect(c.w.tap.connects).toHaveLength(1);
  }, TEST_MS);

  it('binds the call to the signed-in owner and to a fresh microphone intent: an owner port that names no account, no session, no intent and a spent intent each refuse before any socket, and a page the renderer supplies is ignored', async () => {
    const anonymous = await chain();
    anonymous.as({ token: windowsToken });
    await anonymous.win.prepareMicrophone();
    await expect(anonymous.live.start()).rejects.toThrow(trialRefusals.signInAgain);
    expect(anonymous.w.tap.connects).toHaveLength(0);
    const signedOut = await chain({ session: null });
    await expect(signedOut.live.start()).rejects.toThrow(trialRefusals.signedOut);
    expect(signedOut.w.tap.connects).toHaveLength(0);

    const c = await chain();
    await expect(c.live.start()).rejects.toThrow('Start voice from the composer.');
    expect(c.w.tap.connects).toHaveLength(0);
    await enterChained(c, 1);
    await lostPress(c, 1, 'Correction 1.');
    await expect(c.win.startVoice()).rejects.toThrow('A Live call is running. End it first.');
    expect(await c.live.stop()).toMatchObject({ status: 'ended', mode: 'live' });
    expect(c.w.peer.closes).toBe(1);
    // The microphone intent of that call is spent: it is never carried to the next one.
    await expect(c.live.start()).rejects.toThrow('Start voice from the composer.');
    expect(c.w.tap.connects).toHaveLength(1);

    // Main reads History itself and stamps the owner; the page a renderer hands the channel is ignored.
    const supplied = page(c.w);
    c.read.rows = () => [];
    expect(await c.call('owner-window', 'owner:live-settle', supplied)).toEqual({ status: 'read', verdicts: notFound(id(1)) });
    c.read.rows = rows => rows;
    expect(await c.live.settleFromHistory()).toEqual({ status: 'read', verdicts: [{ id: id(1), status: 'saved', messageId: '1' }] });
    expect(c.outbound).toEqual([]);
  }, TEST_MS);

  it('starts Live for a desktop session saved before sign-in kept an account key: it holds only a token and a name, the call is bound to a one-way name of that session, and the saved file, the network and the renderer see nothing new', async () => {
    const legacy = { token: windowsToken, name: 'Dan' };
    const c = await chain({ session: legacy });
    const saved = readFileSync(c.session, 'utf8');
    const named = (await c.ownerPort())!;
    // The name comes from the saved token alone: it is not that token and the same session names the same account on every read.
    expect(named).toEqual({ token: windowsToken, ownerId: expect.stringMatching(/^session:[0-9a-f]{64}$/) });
    expect(String(named.ownerId)).not.toContain(windowsToken);
    expect(await c.ownerPort()).toEqual(named);

    // Through the real owner service, the real preloads and the Live IPC it starts audio-only, and a press left in doubt is held for this session's name only.
    await enterChained(c, 1);
    expect(c.w.tap.connects).toHaveLength(1);
    await lostPress(c, 1, 'Correction 1.');
    expect((await c.live.state()).doubts).toEqual([id(1)]);
    c.as({ token: windowsToken, ownerId: 'owner-b' });
    expect((await c.live.state()).doubts).toEqual([]);
    c.as(undefined);
    expect((await c.live.state()).doubts).toEqual([id(1)]);

    // Nothing was saved, sent or shown: the saved session is byte for byte as it was (no key added, no sign-out), no request left the machine, and neither the token nor its name reaches the renderer.
    expect(readFileSync(c.session, 'utf8')).toBe(saved);
    expect(JSON.parse(saved)).toEqual(legacy);
    expect(c.outbound).toEqual([]);
    expect(c.sockets).toEqual([]);
    expectNoAuthority(c.w, c.seen);
    expect(JSON.stringify(c.seen)).not.toContain(windowsToken);
    expect(JSON.stringify(c.seen)).not.toContain(String(named.ownerId));

    // After a restart the same saved session names the same account, another session names another, and a session that has an account key keeps naming the account by it. (Each chain replaces the last one's IPC, so these come last.)
    expect(await (await chain({ session: legacy })).ownerPort()).toEqual(named);
    expect((await (await chain({ session: { token: `${windowsToken}-other`, name: 'Dan' } })).ownerPort())!.ownerId).not.toBe(named.ownerId);
    expect(await (await chain()).ownerPort()).toEqual({ token: windowsToken, ownerId });
  }, TEST_MS);

  it('reads History through the owner service itself: one authenticated GET of the newest page as the signed-in owner, the route\'s own names for a row, and a missing, malformed or differently named page settles nothing', async () => {
    const c = await chain({ ownHistory: true });
    await enterChained(c, 1);
    await lostPress(c, 1, 'Correction 1.');
    const unsettled = async () => expect((await c.live.state()).doubts).toEqual([id(1)]);

    // The server gives no page, then a page that is not one, then rows named as the binding names them (a page the route never sends).
    await expect(c.live.settleFromHistory()).rejects.toThrow(trialRefusals.history);
    c.route.page = { messages: 'not a page' };
    await expect(c.live.settleFromHistory()).rejects.toThrow(trialRefusals.history);
    c.route.page = page(c.w);
    expect(await c.live.settleFromHistory()).toEqual({ status: 'read', verdicts: notFound(id(1)) });
    await unsettled();

    // The route's own page settles it, and only through the whole binding.
    c.route.page = { messages: c.asRoute(page(c.w).messages) };
    expect(await c.live.settleFromHistory()).toEqual({ status: 'read', verdicts: [{ id: id(1), status: 'saved', messageId: '1' }] });
    expect((await c.live.state()).doubts).toEqual([]);
    expect(c.served).toEqual(Array.from({ length: 3 }, () => ({ url: '/conversation/history?limit=100', authorization: `Bearer ${windowsToken}` })));
    expect(c.outbound.filter(line => line !== 'GET /conversation/history')).toEqual([]);
    expectNoAuthority(c.w, c.seen);
    expect(JSON.stringify(c.seen)).not.toContain(windowsToken);
  }, TEST_MS);

  it('asks for a press that History does not show by its own id, as the owner and only when History finds none: a stored press settles as storage only, and a refusal, another conversation, a changed account or a History conflict leaves it in doubt with nothing sent', async () => {
    const c = await chain({ ownHistory: true });
    await enterChained(c, 1);
    await lostPress(c, 1, 'Correction 1.');
    await lostPress(c, 2, 'Correction 2.');
    const [one, two] = danRows(c.w);
    const sent = c.w.tap.sent.length;
    const stored = (row: Frame, edit: Frame = {}) => ({ submissionId: row.submission.id, kind: 'voice', channel: 'voice', sessionId: row.sessionId, messageId: row.id, sourceTurnId: row.id, ...edit });
    const asked = () => c.looked.map(entry => entry.url.split('?')[0]!.split('/').pop());
    c.route.page = { messages: [] };

    // The newest page shows neither. The server refuses the first and names another conversation for the second: both stay in doubt, and the question carries only ids.
    c.route.lookups.set(id(2), stored(two, { sessionId: '99' }));
    expect(await c.live.settleFromHistory()).toEqual({ status: 'read', verdicts: notFound(id(1), id(2)) });
    expect((await c.live.state()).doubts).toEqual([id(1), id(2)]);
    expect(c.looked.map(entry => entry.url)).toEqual([id(1), id(2)].map(each => `/conversation/submissions/${each}?sessionId=${one.sessionId}&channel=voice&kind=voice`));

    // The account changed while the server was asked: nothing is settled, and the doubt is still there for its own account.
    c.route.lookups.set(id(1), stored(one));
    c.route.during = () => c.as({ token: windowsToken, ownerId: 'another-owner' });
    await expect(c.live.settleFromHistory()).rejects.toThrow(trialRefusals.account);
    c.route.during = undefined;
    c.as(undefined);
    expect((await c.live.state()).doubts).toEqual([id(1), id(2)]);

    // History shows the second press with other words: that is a conflict and is never overridden by a lookup, which carries no words. The first is found by its id.
    c.route.page = { messages: c.asRoute(page(c.w, row => ({ ...row, text: 'Other words.' })).messages.filter(row => row.submissionId === id(2))) };
    expect(await c.live.settleFromHistory()).toEqual({ status: 'read', verdicts: [{ id: id(1), status: 'saved', messageId: one.id, outcome: 'stored_unknown' }, { id: id(2), status: 'conflict', messageId: two.id }] });
    expect(asked()).toEqual([id(1), id(2), id(1), id(1)]);
    expect((await c.live.state()).doubts).toEqual([id(2)]);

    expect(c.w.tap.sent).toHaveLength(sent);
    expect(c.outbound.filter(line => line !== 'GET /conversation/history')).toEqual([]);
    expect(c.looked.every(entry => entry.authorization === `Bearer ${windowsToken}`)).toBe(true);
    expect(JSON.stringify(c.seen)).not.toContain(windowsToken);
  }, TEST_MS);

  it('locates the answer of a saved press whose reply the host called ambiguous by an exact lookup in its own conversation, and hands the page only ids: a differing root or conversation, a missing or self-naming answer, a refusal, another account and a press with no such notice leave it unresolved, and nothing is sent', async () => {
    const c = await chain({ ownHistory: true });
    await enterChained(c, 1);
    const accept = async (n: number) => {
      const receipt = await c.live.sendText(id(n), `Question ${n}?`);
      expect(receipt).toMatchObject({ status: 'accepted' });
      return (receipt as { messageId: string }).messageId;
    };
    const unavailable = (messageId: string, reason: string) => c.w.tap.inject({ type: 'jarvis.voice.reply.unavailable', messageId, reason });
    const [one, two, three] = [await accept(1), await accept(2), await accept(3)] as [string, string, string];
    const session = String(pressRows(c.w, 1)[0]!.sessionId);
    unavailable(one, 'ambiguous');
    unavailable(three, 'timeout');
    await until(() => c.w.events.filter(event => event.type === 'jarvis.voice.reply.unavailable').length === 2, 'both notices');
    const sent = c.w.tap.sent.length;
    const body = (edit: Frame = {}) => ({ submissionId: id(1), kind: 'voice', channel: 'voice', sessionId: session, messageId: one, sourceTurnId: one, answerMessageId: '900', ...edit });
    const none = { status: 'read', verdicts: [] };
    const settle = async (stored?: Frame) => {
      if (stored) c.route.lookups.set(id(1), stored); else c.route.lookups.delete(id(1));
      return c.live.settleFromHistory();
    };

    // Only the ambiguous press is asked for, as the owner, by its voice UUID, its own conversation and its own message id as the root: no delegation, no words, no History.
    expect(await settle()).toEqual(none);
    expect(c.looked).toEqual([{ url: `/conversation/submissions/${id(1)}?sessionId=${session}&channel=voice&kind=voice&sourceTurnId=${one}`, authorization: `Bearer ${windowsToken}` }]);
    // Every near miss leaves it unresolved and asked for again: another root or conversation, no answer, an answer that names the press itself or is not an id, a press that was never dispatched.
    for (const edit of [{ sourceTurnId: two }, { sessionId: '99' }, { answerMessageId: undefined }, { answerMessageId: one }, { answerMessageId: 'abc' }, { answerMessageId: undefined, dispatch: 'undispatched' }, { answerMessageId: '900', dispatch: 'undispatched' }]) {
      expect(await settle(body(edit))).toEqual(none);
    }
    // Another account asks nothing and learns nothing; an account that changes during the question settles nothing; the press is still waiting for its own.
    const other = { token: windowsToken, ownerId: 'owner-b' };
    const asked = c.looked.length;
    c.as(other);
    expect(await settle(body())).toEqual(none);
    expect(c.looked).toHaveLength(asked);
    c.as(undefined);
    c.route.during = () => c.as(other);
    await expect(settle(body())).rejects.toThrow(trialRefusals.account);
    c.route.during = undefined;
    c.as(undefined);

    // The stored answer of that press, in that conversation, is handed on once, as ids alone.
    const found = await settle(body());
    expect(found).toEqual({ ...none, answers: [{ messageId: one, answerMessageId: '900', sessionId: session }] });
    expect(JSON.stringify(found)).not.toContain(id(1));
    const asking = c.looked.length;
    expect(await settle(body())).toEqual(none);
    expect(c.looked).toHaveLength(asking);
    expect(c.looked.every(entry => entry.url.startsWith(`/conversation/submissions/${id(1)}?`) && entry.authorization === `Bearer ${windowsToken}`)).toBe(true);
    expect(c.w.tap.sent).toHaveLength(sent);
    expect(c.outbound).toEqual([]);
    expect(JSON.stringify(c.seen)).not.toContain(windowsToken);
    expectNoAuthority(c.w, c.seen);
  }, TEST_MS);

  it('gives the owner window scoped controls and nothing else: foreign windows are refused, every argument is validated, a foreign or stale peer answer is ignored, nothing carries authority, and without the injected entry no Live channel exists', async () => {
    const c = await chain();
    const channels = ['control', 'forget', 'settle', 'start', 'state', 'stop', 'text'].map(name => `owner:live-${name}`);
    expect([...ipc.handlers.keys()].filter(name => name.startsWith('owner:live-')).sort()).toEqual(channels);
    for (const channel of channels) await expect(c.foreign(channel)).rejects.toThrow('Unknown window.');
    expect(Object.keys(c.exposed)).toEqual(['jarvisWindow', 'jarvisLive']);
    expect(Object.keys(c.live).sort()).toEqual(['forget', 'onEvent', 'providePeer', 'settleFromHistory', 'sendText', 'share', 'start', 'state', 'stop', 'stopAllWork', 'stopRetained', 'stopSpeech', 'stopWork'].sort());

    await enterChained(c, 1);
    const sent = c.w.tap.sent.length;
    const bad = [undefined, null, 'stop', { kind: 'hangup' }, { kind: 'stop', target: 'everything' }, { kind: 'stop_work' }, { kind: 'stop_work', delegationId: 7 }, { kind: 'share', source: 'microphone', state: 'started' }, { kind: 'share', source: 'screen', state: 'paused' }];
    for (const request of bad) await expect(c.call('owner-window', 'owner:live-control', request)).rejects.toThrow(trialRefusals.control);
    await expect(c.call('owner-window', 'owner:live-text', 'not-an-id', 'hi')).rejects.toThrow(trialRefusals.control);
    await expect(c.call('owner-window', 'owner:live-text', id(1), 7)).rejects.toThrow(trialRefusals.control);
    await expect(c.call('owner-window', 'owner:live-forget', {})).rejects.toThrow(trialRefusals.control);
    expect(c.w.tap.sent).toHaveLength(sent);
    await c.live.stopSpeech();
    expect(c.w.tap.sent.at(-1)).toMatchObject({ type: 'jarvis.live.stop' });
    expectNoAuthority(c.w, c.seen);
    expect(JSON.stringify(c.seen)).not.toContain(ownerId);

    // Only the owner window answers the media peer, and only the request that is waiting: a forged answer never becomes the offer.
    const stuck = await chain();
    let asked = false;
    stuck.w.peer.createOffer = () => { asked = true; return new Promise<string>(() => undefined); };
    await stuck.win.prepareMicrophone();
    const starting = stuck.live.start();
    await until(() => asked, 'the offer request');
    const forged = { id: 1, ok: true, sdp: offerSdp(99) };
    ipc.listeners.get('owner:live-peer-result')!({ sender: 'other-window' }, forged);
    ipc.listeners.get('owner:live-peer-result')!({ sender: 'owner-window' }, { ...forged, id: 99 });
    await quiet();
    expect(stuck.w.tap.sent.filter(frame => frame.type === 'jarvis.live.offer')).toEqual([]);
    stuck.w.clock.advance(30_000);
    expect(await starting).toMatchObject({ status: 'refused', reason: 'offer_failed' });

    // Not injected, not there: Realtime is the only voice path and the page has no Live API.
    const plain = await chain({ inject: false });
    expect([...ipc.handlers.keys()].some(name => name.startsWith('owner:live-'))).toBe(false);
    expect(Object.keys(plain.exposed)).toEqual(['jarvisWindow']);
  }, TEST_MS);
});

// The shared Voice controls' Live path (shared/live-voice.mjs: the controller and the renderer peer, both REAL) against the REAL preloads, owner service and host through
// `chain()`. SIMULATED: the microphone (a stream of one fake track that counts its stops), the RTCPeerConnection (gathers nothing; its offer is the host's own made-up SDP plus
// one made-up candidate, as a real one needs a network), Jarvis's audio (a synthetic remote track handed to a recorder, never played), the page timers (the manual clock) and the callbacks of usePreviewChat (recorders).
// UNVERIFIED here, because it needs a Chromium: the real RTCPeerConnection and getUserMedia, the <audio> playback, and the React hook (src/chat/useLiveTrialVoice.ts) around the controller.
const CANDIDATE = 'a=candidate:1 1 udp 2130706431 192.0.2.7 9 typ host\r\n';
type Track = { kind: string; enabled: boolean; stops: number; readyState?: string; stop(): void };
function renderer(c: Chain, options: { candidate?: boolean; hold?: boolean; holdAnswer?: boolean; gather?: boolean; video?: 'camera' | 'screen'; timers?: boolean } = {}) {
  const streams: Array<{ track: Track; getTracks(): Track[]; getAudioTracks(): Track[] }> = [];
  const pcs: any[] = [];
  const remote: Array<{ track: Frame; streams: unknown[] }> = [];
  const patches: Frame[] = [];
  const errors: string[] = [];
  const late: Frame[] = [];
  const unavailable: Frame[] = [];
  const answered: Frame[] = [];
  const statuses: string[] = [];
  const held = { offer: undefined as undefined | (() => void), answer: undefined as undefined | (() => void) };
  const counts = { ended: 0, versions: 100, cleared: 0 };
  class FakePc {
    iceGatheringState = options.gather ? 'gathering' : 'complete';
    connectionState = 'new';
    onconnectionstatechange: null | (() => void) = null;
    localDescription: { sdp: string } | null = null;
    ontrack: unknown = null;
    transceivers: Array<{ track?: Track; kind?: string; init: Frame }> = [];
    channels: string[] = [];
    remote: Frame[] = [];
    closed = 0;
    constructor(readonly config: Frame) { pcs.push(this); }
    // A track makes a transceiver that carries it; a kind alone (`"video"`) is a reserved section with nothing on it, which Dan fills later with `replaceTrack`.
    addTransceiver(source: Track | string, init: Frame) {
      this.transceivers.push(typeof source === 'string' ? { kind: source, init } : { track: source, init });
      return { sender: { replaceTrack: async (next: Track | null) => { c.w.tap.order.push(next ? 'capture.attach' : 'capture.detach'); replaced.push(next); } } };
    }
    createDataChannel(label: string) { this.channels.push(label); return { close() {} }; }
    heard: Track = { kind: 'audio', enabled: true, stops: 0, stop() { this.stops += 1; } };
    getReceivers() { return [{ track: this.heard }]; }
    createOffer() {
      // A real offer has a video section exactly when a video transceiver was added, as the host reads it.
      const kinds = ['audio', ...(this.transceivers.some(({ track, kind }) => (track?.kind ?? kind) === 'video') ? ['video'] : []), 'application'];
      const description = () => ({ type: 'offer', sdp: offerSdp(++counts.versions, kinds) });
      return options.hold ? new Promise(resolve => { held.offer = () => resolve(description()); }) : Promise.resolve(description());
    }
    async setLocalDescription(description: { sdp: string }) { this.localDescription = { sdp: description.sdp + (options.candidate === false ? '' : CANDIDATE) }; }
    async setRemoteDescription(description: Frame) {
      this.remote.push(description);
      if (options.holdAnswer) await new Promise<void>(resolve => { held.answer = resolve; });
    }
    addEventListener() {}
    removeEventListener() {}
    close() { this.closed += 1; }
  }
  const stream = () => {
    const track: Track = { kind: 'audio', enabled: true, stops: 0, stop() { this.stops += 1; } };
    return { track, getTracks: () => [track], getAudioTracks: () => [track] };
  };
  // SIMULATED: the feed Dan selected before the press (the page's one feed): a capture of one video track that counts its stops, and the page's own `stop` for it.
  const replaced: Array<Track | null> = [];
  type Feed = { source: 'camera' | 'screen'; label: string; stream: { getVideoTracks(): Track[] }; track: Track; stops: number; stop(): void };
  const makeFeed = (source: 'camera' | 'screen'): Feed => {
    const track: Track = { kind: 'video', enabled: true, stops: 0, readyState: 'live', stop() { this.stops += 1; this.readyState = 'ended'; c.w.tap.order.push('capture.stop'); } };
    const feed: Feed = { source, label: source === 'screen' ? 'Shared screen' : 'Camera', stream: { getVideoTracks: () => [track] }, track, stops: 0, stop() { feed.stops += 1; track.stop(); } };
    return feed;
  };
  const selected = { feed: options.video ? makeFeed(options.video) : null as Feed | null };
  const controller = createLiveVoice({
    live: c.live,
    prepareMicrophone: () => c.win.prepareMicrophone(),
    openMicrophone: async () => { const opened = stream(); streams.push(opened); return opened; },
    createPeer: (opened: ReturnType<typeof stream>, picture?: Frame) => createLivePeer({ RTCPeerConnection: FakePc, stream: opened, onRemote: (track: Frame, handed: unknown[]) => { remote.push({ track, streams: handed }); }, after: c.w.clock.after, ...(picture ? { video: picture as never } : {}) }),
    video: { current: () => selected.feed },
    ...(options.timers ? { after: c.w.clock.after } : {}),
    callbacks: {
      patch: (values: Frame) => { patches.push(values); }, status: (text: string) => { statuses.push(text); }, ended: () => { counts.ended += 1; },
      // The shipped controls clear the notice with an empty message when a call begins; that is not a notice.
      error: (message: string) => { if (message) errors.push(message); else counts.cleared += 1; },
      late: (receipt: Frame) => { late.push(receipt); }, unavailable: (notice: Frame) => { unavailable.push(notice); }, answered: (found: Frame) => { answered.push(found); }, began: () => undefined,
    },
  });
  c.live.onEvent(controller.receive);
  return {
    controller, streams, pcs, remote, patches, errors, late, unavailable, answered, statuses, held, counts, selected, makeFeed, replaced,
    /** SIMULATED: what the newest call's media route says about itself. */
    route(state: string) { const pc = pcs.at(-1); pc.connectionState = state; pc.onconnectionstatechange?.(); },
    /** A bare peer on its own fake microphone, for the rules of the peer itself. `timers` are the gathering waits it asked for. */
    peer() {
      const opened = stream();
      streams.push(opened);
      const timers: Array<() => void> = [];
      return { opened, timers, peer: createLivePeer({ RTCPeerConnection: FakePc, stream: opened, onRemote: () => undefined, after: (_ms: number, run: () => void) => { timers.push(run); return () => undefined; } }) };
    },
    voiceText: () => patches.filter(values => 'voiceText' in values).at(-1)?.voiceText,
    /** The work list and the note under the stop controls as the page last drew them. */
    rows: () => (patches.filter(values => 'liveWork' in values).at(-1)?.liveWork ?? []) as Frame[],
    note: () => (patches.filter(values => 'liveNote' in values).at(-1)?.liveNote ?? null) as string | null,
    /** The video row as the page last drew it: its source, label and state, or nothing. */
    share: () => (patches.filter(values => 'liveShare' in values).at(-1)?.liveShare ?? null) as { source: string; label: string; state: string } | null,
    /** What Dan may still choose mid-call as the page last drew it, or nothing when the call reserved no video. */
    choices: () => (patches.filter(values => 'liveVideo' in values).at(-1)?.liveVideo ?? null) as string[] | null,
    stopped: () => streams.every(opened => opened.track.stops > 0),
    offers: () => c.w.tap.sent.filter(frame => frame.type === 'jarvis.live.offer'),
  };
}

describe('Windows Live trial: the shared Voice controls and the renderer peer', () => {
  it('enters Live from Voice once: one microphone, one offer on one data channel, a second start is busy, a muted track stays local, and a press the page cannot confirm settles only from History and is never sent again', async () => {
    const c = await chain({ ownHistory: true });
    const { w } = c;
    const r = renderer(c);
    const starting = r.controller.start();
    expect(await r.controller.start()).toBe('busy');
    expect(await starting).toBe('live');
    await until(() => r.voiceText() === 'ready', 'typed ready on the page');
    expect({ microphones: r.streams.length, peers: r.pcs.length, offers: r.offers().length, answered: r.pcs[0].remote.length }).toEqual({ microphones: 1, peers: 1, offers: 1, answered: 1 });
    expect(r.pcs[0]).toMatchObject({ config: {}, channels: ['oai-events'], closed: 0 });
    // A host that reserves video gets the video section of the offer with nothing on it: no capture exists until Dan chooses one.
    expect(r.pcs[0].transceivers).toEqual([{ track: r.streams[0]!.track, init: { direction: 'sendrecv', streams: [r.streams[0]] } }, ...(hostReserve ? [{ kind: 'video', init: { direction: 'sendonly' } }] : [])]);
    expect(r.errors).toEqual([]);

    // The microphone is the only mute. With it muted while Jarvis's voice arrives, a typed Send still reaches the same call as ONE input_text frame (the controller never reads the mute) and nothing is
    // cancelled, stopped or handed over: the remote track is left as it was, the call stays Live, and no stop frame is sent. What the host then does with the text is not proven by this frame.
    const voice = { kind: 'audio', enabled: true, name: 'jarvis' };
    r.controller.mute(true);
    expect(r.streams[0]!.track.enabled).toBe(false);
    expect(r.patches.at(-1)).toEqual({ muted: true });
    r.pcs[0].ontrack({ track: voice, streams: [{ name: 'jarvis' }] });
    expect(r.remote.map(item => item.track)).toEqual([voice]);
    const before = w.tap.sent.length;
    expect(await r.controller.sendText(id(1), 'Hello')).toMatchObject({ status: 'accepted' });
    expect(w.tap.sent.slice(before)).toEqual([{ type: TYPED, clientMessageId: id(1), text: 'Hello' }]);
    expect(voice.enabled).toBe(true);
    expect(r.streams[0]!.track).toMatchObject({ enabled: false, stops: 0 });
    expect(r.pcs).toHaveLength(1);
    expect(r.pcs[0]).toMatchObject({ closed: 0 });
    expect(w.realtime.start).not.toHaveBeenCalled();
    expect(await c.live.state()).toMatchObject({ mode: 'live' });
    r.controller.mute(false);
    expect(r.patches.at(-1)).toEqual({ muted: false });
    expect(w.tap.sent.some(frame => frame.type === 'jarvis.live.stop')).toBe(false);
    // Two presses whose receipts are lost: the first meets a server that gives no History page, so it stays in doubt and nothing is shown as sent.
    const lost = async (n: number, text: string) => {
      const dropped = w.tap.dropped;
      w.tap.dropNext(receiptType);
      const pending = r.controller.sendText(id(n), text);
      await until(() => pressRows(w, n).length === 1 && w.tap.dropped === dropped + 1, `press ${n} to be saved and its receipt lost`);
      w.clock.advance(receiptWaitMs);
      expect(await pending).toEqual({ status: 'unconfirmed' });
    };
    await lost(2, 'Make it the 10:15 train.');
    await quiet();
    expect(r.late).toEqual([]);
    expect((await c.live.state()).doubts).toEqual([id(2)]);
    // SIMULATED server: from now on the History route serves the page of the host's store, in the route's own names.
    Object.defineProperty(c.route, 'page', { get: () => ({ messages: c.asRoute(page(w).messages) }), configurable: true });
    await lost(3, 'Window seat.');
    await until(() => r.late.length === 2, 'History to settle both presses');
    expect(r.late).toEqual([2, 3].map(n => ({ clientMessageId: id(n), status: 'accepted', messageId: String(pressRows(w, n)[0]!.id) })));
    expect((await c.live.state()).doubts).toEqual([]);
    expect(w.tap.sent.filter(frame => frame.type === TYPED).map(frame => frame.clientMessageId)).toEqual([id(1), id(2), id(3)]);
    expect(danRows(w)).toHaveLength(3);
    expectNoAuthority(w, r.patches, r.errors, c.seen);
  }, TEST_MS);

  it('an ambiguous notice sends the page to look for the answer at once: the located ids reach it once and after the notice, and a press whose lookup finds nothing adds none', async () => {
    const c = await chain({ ownHistory: true });
    const r = renderer(c);
    expect(await r.controller.start()).toBe('live');
    await until(() => r.voiceText() === 'ready', 'typed ready on the page');
    const messages = [] as string[];
    for (const n of [1, 2]) {
      const receipt = await r.controller.sendText(id(n), `Question ${n}?`);
      expect(receipt).toMatchObject({ status: 'accepted' });
      messages.push((receipt as { messageId: string }).messageId);
    }
    const [one, two] = messages as [string, string];
    const sessionId = String(pressRows(c.w, 1)[0]!.sessionId);
    const sent = c.w.tap.sent.length;
    c.w.tap.inject({ type: 'jarvis.voice.reply.unavailable', messageId: two, reason: 'ambiguous' });
    await until(() => c.looked.length === 1, 'the first look for an answer');
    await quiet();
    expect(r.answered).toEqual([]);
    c.route.lookups.set(id(1), { submissionId: id(1), kind: 'voice', channel: 'voice', sessionId, messageId: one, sourceTurnId: one, answerMessageId: '900' });
    c.w.tap.inject({ type: 'jarvis.voice.reply.unavailable', messageId: one, reason: 'ambiguous' });
    await until(() => r.answered.length === 1, 'the located answer on the page');
    await quiet();
    // Press two is asked for again beside press one and is still not found: only press one is handed on, once.
    expect(r.answered).toEqual([{ messageId: one, answerMessageId: '900', sessionId }]);
    expect(r.unavailable).toEqual([{ messageId: two, reason: 'ambiguous' }, { messageId: one, reason: 'ambiguous' }]);
    expect(c.w.tap.sent).toHaveLength(sent);
    // Hanging up looks once more for press two alone; the answered press is not asked for again.
    r.controller.stop();
    await until(() => c.looked.length === 4, 'the look for an answer when the call ends');
    await quiet();
    expect(c.looked.map(entry => entry.url.split('?')[0]!.split('/').pop())).toEqual([id(2), id(2), id(1), id(2)]);
    expect(r.answered).toHaveLength(1);
    expect(c.outbound).toEqual([]);
    expect(r.errors).toEqual([]);
  }, TEST_MS);

  it('the peer makes one offer, takes one answer and replays nothing: an answer first, a second offer, a second answer or anything after close is refused, the gathering wait is bounded, a missing route is a message, and a late offer after the call is gone is never posted', async () => {
    const c = await chain();
    const { w } = c;
    const first = renderer(c);
    const a = first.peer();
    await expect(a.peer.applyAnswer('v=0')).rejects.toThrow('no offer');
    const sdp = await a.peer.createOffer();
    expect(sdp).toContain('a=candidate:');
    await expect(a.peer.createOffer()).rejects.toThrow('already made');
    await a.peer.applyAnswer('v=0\r\nanswer');
    await expect(a.peer.applyAnswer('v=0\r\nanswer')).rejects.toThrow('already answered');
    a.peer.close();
    await expect(a.peer.createOffer()).rejects.toThrow('closed');
    await expect(a.peer.applyAnswer('v=0')).rejects.toThrow('closed');
    a.peer.close();
    expect(a.opened.getTracks().map(track => track.stops)).toEqual([1]);
    // An answered connection is silent at once and dropped later, once.
    expect({ jarvis: first.pcs[0].heard.stops, closed: first.pcs[0].closed, drops: a.timers.length }).toEqual({ jarvis: 1, closed: 0, drops: 1 });
    a.timers[0]!();
    expect(first.pcs[0].closed).toBe(1);

    // Candidates still being gathered: the offer waits for them, but never longer than its bound, and says so when it has none.
    const slowGather = renderer(c, { gather: true, candidate: false }).peer();
    const gathering = slowGather.peer.createOffer();
    const refusedRoute = expect(gathering).rejects.toThrow(liveMessages.route);
    await until(() => slowGather.timers.length === 1, 'the gathering wait');
    slowGather.timers[0]!();
    await refusedRoute;

    // Through main: no candidate means no route, said at once and posted nowhere.
    const none = renderer(c, { candidate: false });
    expect(await none.controller.start()).toBe('failed');
    expect(none.errors).toEqual([liveMessages.start]);
    expect(none.stopped()).toBe(true);
    expect(none.pcs[0].closed).toBe(1);
    expect(none.offers()).toEqual([]);
    expect(none.controller.active()).toBe(false);
    expect(none.patches.at(-1)).toMatchObject({ voice: false, voicePhase: 'idle' });

    // An offer that never finishes: main gives up after its own wait, the page stops, and the offer that finally comes is not posted and its answer is not applied.
    const slow = renderer(c, { hold: true });
    const waiting = slow.controller.start();
    await until(() => slow.held.offer !== undefined, 'the offer request');
    w.clock.advance(30_000);
    expect(await waiting).toBe('failed');
    expect(slow.errors).toEqual([liveMessages.start]);
    slow.held.offer!();
    await quiet();
    expect(slow.offers()).toEqual([]);
    expect(slow.pcs[0].remote).toEqual([]);
    expect(slow.stopped()).toBe(true);

    // The next call is a clean one.
    const again = renderer(c);
    expect(await again.controller.start()).toBe('live');
    expect(again.pcs[0].remote).toHaveLength(1);
    await until(() => again.voiceText() === 'ready', 'typed ready');
    expect(await again.controller.sendText(id(9), 'Still here?')).toMatchObject({ status: 'accepted' });
  }, TEST_MS);

  it('a host without Live tells Dan so, starts nothing else and releases the microphone; End says nothing and leaves the next call usable; an ended call is told once, an event about an older call never ends a newer one, and a late receipt still reaches Dan\'s message', async () => {
    const c = await chain();
    const { w } = c;
    w.harness.service.failNextAttach(503);
    const fell = renderer(c);
    expect(await fell.controller.start()).toBe('failed');
    expect(fell.controller.active()).toBe(false);
    expect(fell.stopped()).toBe(true);
    expect(fell.pcs[0].closed).toBe(1);
    expect(fell.errors).toEqual([liveMessages.unavailable]);
    expect(fell.patches.at(-1)).toMatchObject({ voice: false, voicePhase: 'idle' });
    expect(await c.live.state()).toMatchObject({ mode: 'idle' });
    // SIMULATED: no Realtime socket was opened for the Live press (every non-loopback request is recorded), so ordinary Voice stays Dan's own, separate start.
    expect(c.sockets).toEqual([]);
    // The host's orphan closer is told by Foundry that the failed attach's session is closed, as in the transport-level refusal test.
    const failed = w.harness.sid();
    await until(() => w.harness.closes(failed) === 1, 'the closer\'s session.close');
    w.harness.service.closeSession(failed, 'close_requested');
    await until(() => w.harness.logged('voice.live_entry.orphan_closed') === 1, 'the close to be confirmed');

    const r = renderer(c);
    expect(await r.controller.start()).toBe('live');
    await until(() => r.voiceText() === 'ready', 'typed ready');
    const sid = w.harness.sid();
    // SIMULATED: the end of an older call, arriving while main still holds a live call, ends nothing.
    r.controller.receive({ type: 'live.ended', reason: 'disconnected' });
    await quiet();
    expect({ active: r.controller.active(), errors: r.errors, ended: r.counts.ended, closed: r.pcs[0].closed }).toEqual({ active: true, errors: [], ended: 0, closed: 0 });

    // REAL: the socket goes. Main is idle, so the page ends, once, and says so.
    w.tap.loseSocket();
    await until(() => !r.controller.active(), 'the call to end on the page');
    expect({ errors: r.errors, ended: r.counts.ended, stopped: r.stopped(), jarvis: r.pcs[0].heard.stops }).toEqual({ errors: [liveMessages.lost], ended: 1, stopped: true, jarvis: 1 });
    w.clock.advance(2000);
    expect(r.pcs[0].closed).toBe(1);
    expect(r.patches.at(-1)).toMatchObject({ voice: false, voicePhase: 'idle', voiceText: null });
    expect(await r.controller.sendText(id(1), 'Too late')).toMatchObject({ status: 'refused' });

    // A receipt that arrives for a call that is gone is still Dan's message, by its own id; the failed-reply notice is passed on as it came.
    r.controller.receive({ type: lateReceiptType, clientMessageId: id(7), status: 'accepted', messageId: 'm-7' });
    r.controller.receive({ type: lateReceiptType, clientMessageId: id(8), status: 'rejected', reason: 'conflict' });
    r.controller.receive({ type: lateReceiptType, clientMessageId: 7, status: 'accepted' });
    expect(r.late).toEqual([{ clientMessageId: id(7), status: 'accepted', messageId: 'm-7' }, { clientMessageId: id(8), status: 'rejected', reason: 'conflict' }]);

    // The next call is another conversation, and the old call's end event, delivered late, does not end it. A deliberate End is silent.
    const next = renderer(c);
    expect(await next.controller.start()).toBe('live');
    await until(() => next.voiceText() === 'ready', 'typed ready');
    expect(w.harness.sid()).not.toBe(sid);
    next.controller.receive({ type: 'live.ended', reason: 'disconnected' });
    await quiet();
    expect(next.controller.active()).toBe(true);
    next.controller.stop();
    expect(await next.controller.sendText(id(2), 'After End')).toMatchObject({ status: 'refused' });
    expect({ errors: next.errors, ended: next.counts.ended, stopped: next.stopped() }).toEqual({ errors: [], ended: 1, stopped: true });
    // The same controls start again at once: the start waits for main to have ended the call and never meets busy.
    expect(await next.controller.start()).toBe('live');
    await until(() => next.voiceText() === 'ready', 'typed ready');
    next.controller.dispose();
    expect(next.stopped()).toBe(true);
    expectNoAuthority(w, r.patches, r.errors, next.patches, c.seen);
  }, TEST_MS);

  // SIMULATED peer and clock: what a real connection sends while it is held, and what Foundry does with it, are not shown here.
  it('Stop silences the microphone, the picture and Jarvis at once, sends the hangup while the connection is still up, and drops the connection two seconds later, answered or not, without holding or touching the next call', async () => {
    const c = await chain(hostReserve ? { entry: { reserveVideo: undefined } } : {});
    const { w } = c;
    const r = renderer(c, { video: 'screen', timers: true });
    const closed = () => r.pcs.map(pc => pc.closed);
    const begin = async () => {
      expect(await r.controller.start()).toBe('live');
      await until(() => r.voiceText() === 'ready', 'typed ready');
    };
    await begin();
    const feed = r.selected.feed!;

    r.controller.stop();
    // A host that lists no `shares` is offered no picture, so the call never took Dan's feed and the shared Stop leaves it: the page's End releases it (`stopAllCaptures`, useLiveTrialVoice).
    expect({ microphone: r.stopped(), sections: r.pcs[0].transceivers.map(({ track, kind }) => track?.kind ?? kind), picture: feed.track.readyState, released: feed.stops, jarvis: [r.pcs[0].heard.enabled, r.pcs[0].heard.stops], closed: closed() })
      .toEqual({ microphone: true, sections: hostVideo ? ['audio', 'video'] : ['audio'], picture: hostVideo ? 'ended' : 'live', released: hostVideo ? 1 : 0, jarvis: [false, 1], closed: [0] });
    await until(() => w.tap.sent.some(frame => frame.type === 'jarvis.live.hangup'), 'the hangup');
    w.clock.advance(1999);
    expect(closed()).toEqual([0]);
    w.clock.advance(1);
    expect(closed()).toEqual([1]);

    // Stop, then Start at once: the new call is live while the old connection is still held, and its release leaves the new one alone.
    await begin();
    r.controller.stop();
    await begin();
    expect(closed()).toEqual([1, 0, 0]);
    w.clock.advance(2000);
    expect(closed()).toEqual([1, 1, 0]);
    expect(r.pcs[2].heard).toMatchObject({ enabled: true, stops: 0 });
    expect(r.controller.active()).toBe(true);

    // A dead line: the host never answers, and the connection is dropped on time all the same.
    w.tap.goDark();
    r.controller.stop();
    expect(closed()).toEqual([1, 1, 0]);
    w.clock.advance(2000);
    expect(closed()).toEqual([1, 1, 1]);
    w.clock.advance(10_000);
  }, TEST_MS);

  // SIMULATED: a connection that is still applying the answer when Dan presses End.
  it('End while the answer is still being applied silences at once and closes the session without waiting for it', async () => {
    const c = await chain();
    const { w } = c;
    const r = renderer(c, { holdAnswer: true, timers: true });
    const starting = r.controller.start();
    await until(() => r.held.answer !== undefined, 'the answer');
    const sid = w.harness.sid();

    r.controller.stop();
    expect({ stopped: r.stopped(), active: r.controller.active() }).toEqual({ stopped: true, active: false });
    await until(() => w.harness.closes(sid) === 1, 'the session.close');
    expect(w.tap.sent.map(frame => frame.type)).toEqual(['jarvis.live.offer', 'jarvis.live.end']);

    r.held.answer!();
    expect(await starting).toBe('stopped');
    expect(r.errors).toEqual([]);
  }, TEST_MS);

  it('a hangup the host refuses as stale is followed by End, and the session is closed once', async () => {
    const c = await chain();
    const { w } = c;
    const r = renderer(c, { timers: true });
    expect(await r.controller.start()).toBe('live');
    await until(() => r.voiceText() === 'ready', 'typed ready');
    const sid = w.harness.sid();

    w.tap.bendNext('jarvis.live.hangup', { epoch: 99 });
    r.controller.stop();
    await until(() => w.harness.closes(sid) === 1, 'the session.close');
    expect(w.tap.received.find(frame => frame.type === 'jarvis.live.control.result')!.result).toMatchObject({ status: 'rejected', reason: 'stale_epoch' });
    expect(w.tap.sent.map(frame => frame.type)).toEqual(['jarvis.live.offer', 'jarvis.live.hangup', 'jarvis.live.end']);
    await quiet();
    expect({ errors: r.errors, closes: w.harness.closes(sid) }).toEqual({ errors: [], closes: 1 });
  }, TEST_MS);

  // SIMULATED: Foundry reporting the connection lost, and the host's clock. The Windows client never offers again by itself.
  it.skipIf(reofferMs === undefined)('a session the host loses ends the call once, with capture off and nothing restarted, and the next Start is a new call', async () => {
    const c = await chain(hostReserve ? { entry: { reserveVideo: undefined } } : {});
    const { w } = c;
    const r = renderer(c, { video: 'screen', timers: true });
    const begin = async () => {
      expect(await r.controller.start()).toBe('live');
      await until(() => r.voiceText() === 'ready', 'typed ready');
    };
    await begin();
    const lost = w.harness.sid();
    const feed = r.selected.feed!;

    w.harness.service.closeSession(lost, 'connection_lost');
    await until(() => r.voiceText() === 'reconnecting', 'the session to end');
    w.harness.clock.advance(reofferMs! - 1);
    await quiet();
    expect({ active: r.controller.active(), errors: r.errors, stopped: r.stopped() }).toEqual({ active: true, errors: [], stopped: false });

    w.harness.clock.advance(1);
    await until(() => !r.controller.active(), 'the call to end on the page');
    // What main told the page: a bare socket close would read `disconnected` and show the same words.
    const why = (c.seen as Array<[string, Frame | null]>).filter(([, value]) => value?.type === 'live.ended').map(([, value]) => value!.reason);
    expect({ why, errors: r.errors, ended: r.counts.ended, microphone: r.stopped(), picture: feed.track.readyState, jarvis: [r.pcs[0].heard.enabled, r.pcs[0].heard.stops] })
      .toEqual({ why: ['session_lost'], errors: [liveMessages.lost], ended: 1, microphone: true, picture: 'ended', jarvis: [false, 1] });
    w.clock.advance(2000);
    expect(r.pcs[0].closed).toBe(1);
    expect(r.patches.at(-1)).toMatchObject({ voice: false, voicePhase: 'idle', voiceText: null });
    expect(await c.live.state()).toMatchObject({ mode: 'idle' });
    expect({ microphones: r.streams.length, offers: r.offers().length }).toEqual({ microphones: 1, offers: 1 });

    r.selected.feed = null;
    await begin();
    expect(w.harness.sid()).not.toBe(lost);
    expect(r.offers()).toHaveLength(2);
    expect(await r.controller.sendText(id(1), 'Back again')).toMatchObject({ status: 'accepted' });
  }, TEST_MS);

  // SIMULATED dead network: the socket stays "open" to both sides and nothing crosses it, so only the manual clock ends a wait.
  it('a dead line does not hold End or the next start: the microphone stops at once, an End the host never answered is said to be unconfirmed, and Dan can start again after one End or two', async () => {
    const c = await chain();
    const { w } = c;
    const r = renderer(c, { timers: true });
    const begin = async () => {
      expect(await r.controller.start()).toBe('live');
      await until(() => r.voiceText() === 'ready', 'typed ready');
    };

    // Nobody starts again, so Dan is told that the end is not confirmed, after the transport's own two waits.
    await begin();
    w.tap.goDark();
    r.controller.stop();
    expect({ stopped: r.stopped(), active: r.controller.active(), errors: r.errors }).toEqual({ stopped: true, active: false, errors: [] });
    await until(() => w.tap.sent.at(-1)!.type === 'jarvis.live.hangup', 'the hangup');
    w.clock.advance(5000);
    await until(() => w.tap.sent.at(-1)!.type === 'jarvis.live.end', 'the End behind the unanswered hangup');
    w.clock.advance(3000);
    await until(() => r.errors.length === 1, 'the unconfirmed End');
    expect(r.errors).toEqual([liveMessages.confirm]);
    expect(await c.live.state()).toMatchObject({ mode: 'idle' });

    // One End, then Start at once: the start waits two seconds for the old End, not for both of the transport's waits.
    await begin();
    w.tap.goDark();
    r.controller.stop();
    const offers = r.offers().length;
    const again = r.controller.start();
    await quiet();
    expect(r.offers()).toHaveLength(offers);
    w.clock.advance(2000);
    expect(await again).toBe('live');
    await until(() => r.voiceText() === 'ready', 'typed ready after one End');

    // End, Start, End, Start with the first End still unanswered: the newest start is not refused as "already running".
    w.tap.goDark();
    r.controller.stop();
    const abandoned = r.controller.start();
    r.controller.stop();
    await begin();
    w.clock.advance(2000);
    expect(await abandoned).toBe('stopped');

    // What the abandoned Ends had to say is never said over the newer call.
    w.clock.advance(10_000);
    await quiet();
    expect({ active: r.controller.active(), errors: r.errors }).toEqual({ active: true, errors: [liveMessages.confirm] });
    expect(await r.controller.sendText(id(1), 'Still here?')).toMatchObject({ status: 'accepted' });
    expect(r.streams.slice(0, -1).every(opened => opened.track.stops > 0)).toBe(true);
  }, TEST_MS);

  // SIMULATED media route: the fake peer connection says what a real one would.
  it('tells Dan when its own media route drops: reconnecting is shown, a failed route ends the call with the microphone off and the host told, and nothing starts again by itself', async () => {
    const c = await chain();
    const { w } = c;
    const r = renderer(c);
    expect(await r.controller.start()).toBe('live');
    await until(() => r.voiceText() === 'ready', 'typed ready');

    r.route('connected');
    r.route('disconnected');
    expect(r.statuses.at(-1)).toBe('Reconnecting…');
    r.controller.mute(true);
    r.controller.mute(false);
    expect(r.statuses.at(-1)).toBe('Reconnecting…');
    r.route('connected');
    expect(r.statuses.at(-1)).toBe('Listening');
    expect(r.controller.active()).toBe(true);

    r.route('failed');
    expect({ errors: r.errors, ended: r.counts.ended, stopped: r.stopped(), jarvis: r.pcs[0].heard.stops, active: r.controller.active() }).toEqual({ errors: [liveMessages.lost], ended: 1, stopped: true, jarvis: 1, active: false });
    w.clock.advance(2000);
    expect(r.pcs[0].closed).toBe(1);
    expect(r.patches.at(-1)).toMatchObject({ voice: false, voicePhase: 'idle' });
    await until(() => w.harness.store.ended.length === 1, 'the conversation to end');
    await quiet();
    expect({ peers: r.pcs.length, offers: r.offers().length }).toEqual({ peers: 1, offers: 1 });

    // A route that never came up says so instead.
    expect(await r.controller.start()).toBe('live');
    r.route('failed');
    expect(r.errors).toEqual([liveMessages.lost, liveMessages.route]);
  }, TEST_MS);

  // The page half alone, on a stub of `jarvisLive` (SIMULATED: every host answer): which lines the list draws, which one a stop may name, and what each answer is allowed to say.
  it('draws the announced work as lines a stop may name only when nothing shares the name, shows a stop answer as a note that removes nothing, gives an unknown lookup no stop, and reads mute back from the microphone', async () => {
    const timers: Array<() => void> = [];
    const track = { enabled: true, stops: 0, stop() { this.stops += 1; } };
    const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
    let obeys = true;
    const peer = { setMuted(value: boolean) { if (obeys) track.enabled = !value; }, muted: () => !track.enabled, close() {} };
    const applied: Frame = { status: 'applied', receipt: { scope: 'work', calls: [{ callId: 'x', effect: 'unconfirmed' }] } };
    const live = {
      providePeer() {}, start: async () => ({ status: 'started', mode: 'live' }), stop: async () => ({ status: 'ended' }), state: async () => ({ mode: 'live' }), settleFromHistory: async () => ({ verdicts: [] }),
      stopAllWork: vi.fn(async (..._args: unknown[]) => applied), stopWork: vi.fn(async (..._args: unknown[]) => applied), stopRetained: vi.fn(async (..._args: unknown[]) => applied),
    };
    const patches: Frame[] = [];
    const controller = createLiveVoice({
      live, prepareMicrophone: async () => undefined, openMicrophone: async () => stream, createPeer: () => peer,
      callbacks: { patch: (values: Frame) => { patches.push(values); }, status: () => undefined, ended: () => undefined, error: () => undefined },
      after: (_ms: number, run: () => void) => { timers.push(run); return () => { const at = timers.indexOf(run); if (at >= 0) timers.splice(at, 1); }; },
    });
    const rows = () => (patches.filter(values => 'liveWork' in values).at(-1)?.liveWork ?? []) as Frame[];
    const note = () => patches.filter(values => 'liveNote' in values).at(-1)?.liveNote ?? null;
    const work = (phase: string, callId: string, extra: Frame = {}) => controller.receive({ type: 'live.work', phase, callId, ...(phase === 'started' ? { tool: 'ask_jarvis' } : {}), ...extra });
    expect(await controller.start()).toBe('live');
    expect(patches.some(values => values.liveCall === true)).toBe(true);

    work('started', 'typed_1');
    work('started', 'typed_1', { delegationId: 'd1' });
    expect(rows()).toEqual([
      { key: 'lookup:typed_1', executor: 'lookup', tool: 'ask_jarvis', phase: 'running', stoppable: false },
      { key: 'provider:typed_1:d1', executor: 'provider', tool: 'ask_jarvis', phase: 'running', stoppable: true },
    ]);
    // The call id alone names both, so Stop on the lookup is refused before anything is sent; the delegation id names exactly the provider line.
    expect(await controller.stopOne('lookup:typed_1')).toBeUndefined();
    expect(live.stopRetained).not.toHaveBeenCalled();
    expect(note()).toBe(liveStopMessages.shared);
    await controller.stopOne('provider:typed_1:d1');
    expect(live.stopWork).toHaveBeenCalledWith('d1');
    expect(note()).toBe(`Stop sent for ask_jarvis. ${liveStopMessages.movement}`);
    // The host's answer removed nothing and said nothing about movement; only its own finish ends the line, and then the lookup is named by its call id alone.
    expect(rows()[1]).toMatchObject({ phase: 'running', note: 'sent' });
    expect(note()).not.toMatch(/moved|ended|finished|delivered|success/iu);
    work('finished', 'typed_1', { delegationId: 'd1', outcome: 'stopped' });
    expect(rows()).toEqual([{ key: 'lookup:typed_1', executor: 'lookup', tool: 'ask_jarvis', phase: 'running', stoppable: true }]);
    await controller.stopOne('lookup:typed_1');
    expect(live.stopRetained).toHaveBeenLastCalledWith('typed_1');
    expect(rows()).toHaveLength(1);
    work('finished', 'typed_1', { outcome: 'stopped' });
    work('started', 'typed_1');
    expect(rows()).toEqual([]);

    // Provider work kept past its session is named by its call id from then on.
    work('started', 'call-2', { delegationId: 'd2' });
    controller.receive({ type: 'live.session.ended', reason: 'rotated', reconnectable: true, retained: ['call-2'] });
    await controller.stopOne('provider:call-2:d2');
    expect(live.stopWork).toHaveBeenCalledTimes(1);
    expect(live.stopRetained).toHaveBeenLastCalledWith('call-2');

    // A lookup the host no longer lists is shown as unknown, offers no stop and is refused one; a device report is its own line and `moved` is not one.
    work('started', 'typed_2');
    work('ended', 'typed_2', { outcome: 'unknown' });
    expect(rows().find(row => row.key === 'lookup:typed_2')).toMatchObject({ phase: 'unknown', stoppable: false });
    const asked = live.stopRetained.mock.calls.length;
    await controller.stopOne('lookup:typed_2');
    expect({ asked: live.stopRetained.mock.calls.length - asked, note: note() }).toEqual({ asked: 0, note: liveStopMessages.gone });
    work('effect', 'call-2', { delegationId: 'd2', effect: 'moved' });
    expect(note()).toBe(liveStopMessages.gone);
    work('effect', 'call-2', { delegationId: 'd2', effect: 'device_stopped', receiptId: 'receipt-1' });
    expect(note()).toBe(`${liveStopMessages.device.stopped}: ask_jarvis.`);
    expect(rows().find(row => row.key === 'provider:call-2:d2')).toMatchObject({ phase: 'running', effect: 'stopped' });

    // The note is one reading of one moment: a second stop replaces it and its timer, and the timer clears it.
    await controller.stopAll();
    expect(note()).toBe(`Stop sent for 1 item. ${liveStopMessages.movement}`);
    expect(timers).toHaveLength(1);
    timers[0]!();
    expect(note()).toBeNull();

    // A mute is what the tracks say: a track that stays enabled never shows as muted.
    controller.mute(true);
    expect(patches.at(-1)).toEqual({ muted: true });
    obeys = false;
    controller.mute(false);
    expect(patches.at(-1)).toEqual({ muted: true });
    obeys = true;
    controller.mute(false);
    expect(patches.at(-1)).toEqual({ muted: false });

    // The call ends while a Stop all waits: its answer neither draws a note nor brings a line back, and nothing of the call stays.
    let answer!: (value: Frame) => void;
    live.stopAllWork.mockImplementationOnce(() => new Promise<Frame>(resolve => { answer = resolve; }));
    const pending = controller.stopAll();
    controller.stop();
    const drawn = patches.length;
    answer(applied);
    await pending;
    expect(patches).toHaveLength(drawn);
    expect(patches.at(-1)).toMatchObject({ voice: false, liveCall: false, liveNote: null, liveWork: [] });
    expect(timers).toEqual([]);
    expect(await controller.stopAll()).toBeUndefined();
    expect(live.stopAllWork).toHaveBeenCalledTimes(2);
  }, TEST_MS);

  // SIMULATED host frames, in the shape the host's own tests pin for the registration of a watch: `started` under its own call and delegation, then `finished` when the answer is sent.
  it('lists the model\'s watch registration (watch_for_change) as brief work of its own: the call, the running lookup line, its Stop and the notes stay as they were, and nothing is left behind', async () => {
    const track = { enabled: true, stops: 0, stop() { this.stops += 1; } };
    const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
    const peer = { setMuted(value: boolean) { track.enabled = !value; }, muted: () => !track.enabled, close() {} };
    const live = {
      providePeer() {}, start: async () => ({ status: 'started', mode: 'live' }), stop: async () => ({ status: 'ended' }), state: async () => ({ mode: 'live' }), settleFromHistory: async () => ({ verdicts: [] }),
      stopAllWork: vi.fn(async () => ({ status: 'applied' })), stopWork: vi.fn(async (..._args: unknown[]) => ({ status: 'applied' })), stopRetained: vi.fn(async () => ({ status: 'applied' })),
    };
    const patches: Frame[] = [];
    const errors: string[] = [];
    let ended = 0;
    const controller = createLiveVoice({
      live, prepareMicrophone: async () => undefined, openMicrophone: async () => stream, createPeer: () => peer,
      callbacks: { patch: (values: Frame) => { patches.push(values); }, status: () => undefined, ended: () => { ended += 1; }, error: (message: string) => { if (message) errors.push(message); } },
    });
    const rows = () => (patches.filter(values => 'liveWork' in values).at(-1)?.liveWork ?? []) as Frame[];
    const work = (phase: string, callId: string, delegationId: string, extra: Frame) => controller.receive({ type: 'live.work', phase, callId, delegationId, ...extra });
    expect(await controller.start()).toBe('live');
    work('started', 'call-ask', 'd-ask', { tool: 'ask_jarvis' });
    const ask = { key: 'provider:call-ask:d-ask', executor: 'provider', tool: 'ask_jarvis', phase: 'running', stoppable: true };
    expect(rows()).toEqual([ask]);
    const began = patches.length;

    work('started', 'call-watch', 'd-watch', { tool: 'watch_for_change' });
    expect(rows()).toEqual([ask, { key: 'provider:call-watch:d-watch', executor: 'provider', tool: 'watch_for_change', phase: 'running', stoppable: true }]);
    work('finished', 'call-watch', 'd-watch', { outcome: 'answered' });
    expect(rows()).toEqual([ask]);
    // A repeat or a late start of a finished registration is the same line, never a new one.
    work('started', 'call-watch', 'd-watch', { tool: 'watch_for_change' });
    work('finished', 'call-watch', 'd-watch', { outcome: 'answered' });
    expect(rows()).toEqual([ask]);
    // Every outcome the host gives a registration ends only that line.
    for (const outcome of ['stopped', 'share_ended', 'session_ended']) {
      work('started', `call-${outcome}`, `d-${outcome}`, { tool: 'watch_for_change' });
      work('finished', `call-${outcome}`, `d-${outcome}`, { outcome });
      expect(rows()).toEqual([ask]);
    }
    // Only the work list was drawn: no notice, no error, no end of the call, and no stop was asked for anything.
    expect(patches.slice(began).filter(values => Object.keys(values).some(key => key !== 'liveWork'))).toEqual([]);
    expect({ errors, ended, stops: [live.stopWork.mock.calls.length, live.stopAllWork.mock.calls.length, live.stopRetained.mock.calls.length] }).toEqual({ errors: [], ended: 0, stops: [0, 0, 0] });

    // A registration that shares the lookup's delegation makes that lookup's name ambiguous only while it runs; afterwards a Stop names the lookup's delegation alone.
    work('started', 'call-watch-2', 'd-ask', { tool: 'watch_for_change' });
    expect(rows().find(row => row.key === ask.key)).toMatchObject({ stoppable: false });
    work('finished', 'call-watch-2', 'd-ask', { outcome: 'answered' });
    expect(rows()).toEqual([ask]);
    await controller.stopOne(ask.key);
    expect(live.stopWork.mock.calls).toEqual([['d-ask']]);
  }, TEST_MS);
});

describe.skipIf(!lookupHost)('Windows Live trial: a typed lookup through main and preload', () => {
  it('a failed lookup reaches the Voice controls as one brief notice that claims nothing and suggests nothing, and the next press and lookup work', async () => {
    const c = await chain();
    const { w } = c;
    const r = renderer(c);
    expect(await r.controller.start()).toBe('live');
    await until(() => r.voiceText() === 'ready', 'typed ready');
    // REAL: the host's work executor throws; the failed finish and the single notice come through main and the preload.
    w.harness.failNextRun();
    const receipt = await r.controller.sendText(id(1), 'Question 1?');
    expect(receipt).toMatchObject({ status: 'accepted' });
    await until(() => r.errors.length > 0, 'the notice on the page');
    await quiet();
    expect(r.errors).toEqual([liveMessages.failed]);
    expect(r.unavailable).toEqual([]);
    expect(JSON.stringify(r.errors)).not.toMatch(/retry|again|nothing changed|unchanged|did not happen|sent|delivered|heard|spoken/iu);
    expect(r.controller.active()).toBe(true);
    expect(await r.controller.sendText(id(2), 'Question 2?')).toMatchObject({ status: 'accepted' });
    expect(r.errors).toEqual([liveMessages.failed]);
    // SIMULATED: a timeout's own frame is passed on once, as the unavailable notice of that message.
    r.controller.receive({ type: 'jarvis.voice.reply.unavailable', messageId: '77', reason: 'timeout' });
    r.controller.receive({ type: 'jarvis.voice.reply.unavailable', messageId: '77', reason: 'other' });
    expect(r.unavailable).toEqual([{ messageId: '77', reason: 'timeout' }]);
    // A notice of another kind, or one a window forges after the call, is not the failed lookup.
    r.controller.receive({ type: 'live.notice', kind: 'stopped', callId: 'typed_x' });
    expect(r.errors).toEqual([liveMessages.failed]);
    expectNoAuthority(w, r.patches, r.errors, c.seen);
  }, TEST_MS);

  it('stops a lookup by its call id alone: main validates the argument and stamps the live binding itself, a forged binding from the page is never sent, and the receipt reaches the page without an epoch, a grant or a delegation', async () => {
    const c = await chain();
    const { w } = c;
    const { sid, grant } = await enterChained(c, 1);
    w.harness.voiceAsk(sid, 'delegation-1', 'call-1');
    await until(() => w.harness.started.length === 1, 'the provider work turn');
    const receipt = await c.live.sendText(id(1), 'What is next today?');
    expect(receipt).toMatchObject({ status: 'accepted' });
    const callId = `typed_${(receipt as { messageId: string }).messageId}`;
    await until(() => works(w).some(event => event.callId === callId), 'the lookup to be announced');
    expect(works(w).at(-1)).toEqual({ type: 'live.work', phase: 'started', callId, tool: 'ask_jarvis' });

    const mark = callMark(w, sid);
    const sent = w.tap.sent.length;
    for (const request of [{ kind: 'stop_retained' }, { kind: 'stop_retained', callId: 7 }, { kind: 'stop_retained', callId: '' }, { kind: 'stop_retained', callId: 'x'.repeat(201) }, { kind: 'stop_retained', target: callId }]) {
      await expect(c.call('owner-window', 'owner:live-control', request)).rejects.toThrow(trialRefusals.control);
    }
    await expect(c.foreign('owner:live-control', { kind: 'stop_retained', callId })).rejects.toThrow('Unknown window.');
    expect(w.tap.sent).toHaveLength(sent);
    // A name the host never announced is nothing running: refused in main's client, nothing is sent.
    expect(await c.live.stopRetained('typed_999999')).toEqual({ status: 'rejected', reason: 'unknown_work', local: true });
    expect(w.tap.sent).toHaveLength(sent);

    // The page may add whatever it likes to the request; the frame still carries the binding main holds and the epoch the lookup began in.
    const stopped = await c.call('owner-window', 'owner:live-control', { kind: 'stop_retained', callId, epoch: 9, grantId: 'forged-grant', jarvisSessionId: 'forged-session', delegationId: 'delegation-9' });
    expect(w.tap.sent.slice(sent)).toEqual([{
      type: 'jarvis.live.stop', jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch: 1,
      requestId: expect.stringMatching(/^live-\d+$/u), target: { kind: 'retained_work', epoch: 1, callId },
    }]);
    expect(stopped).toEqual({ status: 'applied', stoppedCallIds: [callId], receipt: { scope: 'work', workTouched: true, calls: [{ callId, tool: 'ask_jarvis', effect: 'never_started' }] } });
    expect(works(w).at(-1)).toEqual({ type: 'live.work', phase: 'finished', callId, outcome: 'stopped' });
    expect(w.harness.started[0]!.signal.aborted).toBe(false);
    expectAudioUntouched(w, sid, mark);
    expect(await c.live.state()).toMatchObject({ mode: 'live' });
    expectNoAuthority(w, c.seen);
    expect(JSON.stringify(c.seen)).not.toContain(ownerId);
    expect(c.outbound).toEqual([]);
  }, TEST_MS);

  it('a Stop on a lookup line reaches the real host and leaves the line to the host: a queued lookup is never started and goes on the host\'s finish, a lookup whose finish was lost becomes outcome unknown on the host\'s nothing_running and goes on a late exact finish, and the provider work, the other lines and the audio are never touched', async () => {
    const c = await chain();
    const { w } = c;
    const r = renderer(c);
    expect(await r.controller.start()).toBe('live');
    await until(() => r.voiceText() === 'ready', 'typed ready');
    const sid = w.harness.sid();
    const own = { jarvisSessionId: w.harness.binds.at(-1)!.grant.jarvisSessionId, grantId: w.harness.binds.at(-1)!.grant.grantId, epoch: 1 };
    w.harness.voiceAsk(sid, 'delegation-1', 'call-1');
    await until(() => w.harness.started.length === 1, 'the provider work turn');
    const first = `typed_${((await r.controller.sendText(id(1), 'Question 1?')) as { messageId: string }).messageId}`;
    const second = `typed_${((await r.controller.sendText(id(2), 'Question 2?')) as { messageId: string }).messageId}`;
    await until(() => r.rows().length === 3, 'the three lines');
    expect(r.rows().map(row => [row.key, row.phase, row.stoppable])).toEqual([
      ['provider:call-1:delegation-1', 'running', true], [`lookup:${first}`, 'running', true], [`lookup:${second}`, 'running', true],
    ]);

    // The first lookup waits behind the provider work, so the host says it never started; the line leaves on the host's own finish, and nothing else moves.
    const mark = callMark(w, sid);
    await r.controller.stopOne(`lookup:${first}`);
    expect(r.note()).toBe('ask_jarvis never started.');
    await until(() => !r.rows().some(row => row.key === `lookup:${first}`), 'the host\'s finish to take the line off');
    expect(works(w).filter(event => event.phase === 'finished').map(event => [event.callId, event.outcome])).toEqual([[first, 'stopped']]);
    expect(r.rows().map(row => row.key)).toEqual(['provider:call-1:delegation-1', `lookup:${second}`]);
    expect(w.harness.started[0]!.signal.aborted).toBe(false);
    expectAudioUntouched(w, sid, mark);

    // The provider work ends and the second lookup runs; its finish is lost on the way, so the line is still running as far as the page knows.
    w.harness.held.get('call-1')!('Done.');
    await until(() => w.harness.started.length === 2 && works(w).some(event => event.phase === 'finished' && event.callId === 'call-1'), 'the second lookup to run');
    w.tap.dropNext('jarvis.live.work.finished');
    const dropped = w.tap.dropped;
    w.harness.held.get(second)!('Your next meeting is at ten.');
    await until(() => w.tap.dropped === dropped + 1, 'the finish to be lost');
    expect(r.rows().map(row => [row.key, row.phase])).toEqual([[`lookup:${second}`, 'running']]);

    const sent = w.tap.sent.length;
    const before = callMark(w, sid);
    await r.controller.stopOne(`lookup:${second}`);
    expect(w.tap.sent.slice(sent)).toEqual([{ type: 'jarvis.live.stop', ...own, requestId: expect.stringMatching(/^live-\d+$/u), target: { kind: 'retained_work', epoch: 1, callId: second } }]);
    await until(() => r.rows().some(row => row.phase === 'unknown'), 'the line to be unknown');
    expect(r.rows()).toEqual([{ key: `lookup:${second}`, executor: 'lookup', tool: 'ask_jarvis', phase: 'unknown', stoppable: false }]);
    expect(r.note()).toBe('ask_jarvis: Jarvis found nothing running. Outcome unknown.');
    expect(r.note()).not.toMatch(/stopped|success|failed|delivered|answered|moved/iu);
    // It offers no second stop: refused on the page, nothing sent.
    const after = w.tap.sent.length;
    await r.controller.stopOne(`lookup:${second}`);
    expect({ sent: w.tap.sent.length - after, note: r.note() }).toEqual({ sent: 0, note: liveStopMessages.gone });
    expectAudioUntouched(w, sid, before);
    expect(await c.live.state()).toMatchObject({ mode: 'live' });

    // SIMULATED: the lost finish arrives late and takes the line off once; nothing is drawn as an error or as a missing reply.
    w.tap.inject({ type: 'jarvis.live.work.finished', callId: second, outcome: 'answered', ...own });
    await until(() => r.rows().length === 0, 'the late finish to take the line off');
    expect({ errors: r.errors, unavailable: r.unavailable, active: r.controller.active() }).toEqual({ errors: [], unavailable: [], active: true });
    expectNoAuthority(w, r.patches, r.errors, c.seen);
  }, TEST_MS);
});

// ---- The shared tab on the first offer ------------------------------------------------------------------------------------------------------------------------------
// Dan refers to the browser tab he explicitly shared in a Live call and can stop sharing it without losing the conversation. The first offer of a call may name the tab (`windowsOrigin {sessionId, surface: 'browser', tabId}` and its
// `windowsTabGrant`), but only when the host's own entry frame said it takes them AND takes the share back (`windowsContext: true` and `windowsUnshare: true`, d6ba0e83d; the runner sets LIVE_CLIENT_CONTEXT=1 and LIVE_CLIENT_UNSHARE=1 for that
// host and for no other) and Dan shared a tab for this press. No share names nothing, and a share on a host that did not say both (b871710ab says only the first) is an ordinary call that says `sharing: "unavailable"`: older hosts never see
// a key or a frame they do not know (cb339f209 ENDS a call for an offer key, LIVE_CLIENT_STRICT=1). When Dan stops sharing in the browser panel the local access ends at once and the host is sent `jarvis.live.windows.unshare`; its word
// (`unshared`) comes only after the app confirmed, and a failure ends the call visibly. REAL on d6ba0e83d: the entry flags, the host's own verification against its own workspace broker (a connected app under a client id, with a snapshot that lists
// its tabs), its binding, its spoken origin on the work it dispatches, its revocation of the grant with the call and on an unshare, its refusal and its close; the Windows wire module, transport, trial and main binding, and (the panel chain
// tests) the REAL browser panel (electron/panel-browser.mjs, behind a fake WebView2 helper and window) and the REAL owner service. SIMULATED: the Windows app (the `windows` port of the trial in the other tests answers what the press shared and
// captured and records each release, and a release mints the tab's next grant, as revokeShare does), the workspace feed's answers behind main (a stub that applies the feed's two rules over the real panel), Dan's spoken words (the host test's
// own `voiceAsk`, which injects the provider's call), and an older host (the entry frame with a flag removed, or put on). Never proven here: the real Electron main process (main.mjs), the real WebView2 helper, the real workspace feed, a real
// Windows app, a real Chromium tab, and what a provider does with the origin.
const windowsClient = '7c1f1c4e-0a3b-4f5d-9e2a-3b6d8c0f1a21';
const bareClient = '2e6b0b64-8f1d-4c53-a7e9-4d0a6c1b9e32';
const tabOne = 'web-00000000-0000-4000-8000-000000000001';
const tabTwo = 'web-00000000-0000-4000-8000-000000000002';
const tabGrant = '3a9d2f4e-6b1c-4e7a-8d5f-0c2b7a9e1d44';
const nextGrant = '5c1e8a77-2d4b-4a39-9f60-7e3d1b2c4a58';
const stranger = '00000000-0000-0000-0000-000000000099';
/** What the trial's `windows.resolve` answers: the origin of the press and, for a tab Dan explicitly shared, its grant. */
const originNamed = (sessionId: string, tabId?: string, grant?: string): Frame => ({
  origin: { sessionId, surface: tabId ? 'browser' : 'desktop', ...(tabId ? { tabId } : {}) },
  ...(grant ? { grant } : {}),
});
/** What a context looks like on the wire. */
const desktopOf = (sessionId: string): Frame => ({ windowsOrigin: { sessionId, surface: 'desktop' } });
const sharedOf = (sessionId: string, tabId = tabOne, grant = tabGrant): Frame => ({ windowsOrigin: { sessionId, surface: 'browser', tabId }, windowsTabGrant: grant });
const nothingMade = (w: World) => [w.harness.store.created.length, w.harness.binds.length, w.harness.service.creates.length];
const offersSent = (w: World) => w.tap.sent.filter(frame => frame.type === 'jarvis.live.offer');
/** The tab the press shared, as the trial's `windows.shared` names it. */
const sharedTab = (tabId = tabOne) => ({ tabId, title: 'Tab one' });
/** The entry of a host that takes the shared page and the share back, one that says nothing, and the two that say only one of the two (b871710ab says the first): SIMULATED, for the tests that must run on any host. */
const advertising = { windowsContext: true, windowsUnshare: true };
const silent = { windowsContext: undefined, windowsUnshare: undefined };
const contextOnly = { windowsContext: true, windowsUnshare: undefined };
const unshareOnly = { windowsContext: undefined, windowsUnshare: true };

/**
 * Dan's Windows app as the host's workspace broker holds it (connected under its own client id, with a snapshot that lists one open tab) and the port main hands the trial.
 * `press.shared` is the tab the press shared (a tab by default; nothing for a press that shared none), `press.resolve` is what the capture of the press resolves to; `press.revoked` records each release, and a release mints
 * the tab's next grant (`press.grant()`), as the panel's revokeShare does. `press.panelShares` is whether the panel still shares the tab under the grant it gave (`windows.holds`): `stopSharing()` is Dan turning Share off in the panel,
 * which ends it for that grant and tells the trial, as the panel's own stop does through the owner service. SIMULATED: the panel itself is the REAL one in the panel chain tests below.
 */
async function originWorld() {
  const press = {
    asked: 0,
    issued: 0,
    panelShares: true,
    revoked: [] as Array<[string, string]>,
    shared: sharedTab() as ReturnType<typeof sharedTab> | undefined,
    resolve: (async () => undefined) as () => Promise<Frame | undefined>,
    follow: undefined as undefined | (() => Promise<Frame | undefined>),
    grant: () => [tabGrant, nextGrant][press.issued]!,
  };
  const windows = {
    shared: () => press.shared,
    resolve: async () => { press.asked += 1; return press.resolve(); },
    follow: async () => press.follow?.(),
    revoke: (tabId: string, grant: string) => { press.revoked.push([tabId, grant]); press.issued += 1; w.tap.order.push('windows.revoke'); },
    holds: (_tabId: string, grant: string) => press.panelShares && grant === press.grant(),
  };
  const w = await world({ boundOrigin: true }, undefined, windows);
  /** Dan turns Share off in the panel and the panel reports it: the shared tab is no longer held under the grant it gave. */
  const stopSharing = () => { press.panelShares = false; return w.trial.shareChanged(); };
  const workspace = w.harness.app.workspaceCommands;
  const connect = (owner: string, client: string) => {
    const connection = workspace.connect(owner, () => true, false, client);
    cleanups.push(() => { connection.close(); });
    return connection;
  };
  const app = connect(ownerId, windowsClient);
  const show = (tabs: ReadonlyArray<{ viewId: string; title: string; state?: string }>) =>
    workspace.updateSnapshot(ownerId, app.sessionId, { device: { kind: 'desktop' }, windows: tabs, contextPanelOpen: false } as never, windowsClient);
  expect(show([{ viewId: tabOne, title: 'Tab one' }])).toBe(true);
  return { w, press, app, show, connect, workspace, stopSharing, channel: workspace.windowsBrowser };
}

/** One more spoken ask in the call; resolves with the origin the host handed the executor for it. */
async function spokenOrigin(w: World, sessionId: string, n: number) {
  w.harness.voiceAsk(sessionId, `delegation-${n}`, `call-${n}`);
  await until(() => w.harness.started.length === n, `the work turn of call-${n}`);
  const origin = w.harness.started[n - 1]!.request.windowsOrigin;
  // No key beyond the host's own shape, on every host: `toMatchObject` below would let an extra one through.
  const allowed = ['clientId', 'ownerId', 'surface', 'tabId', 'grant', 'liveWork', ...(hostHolds ? ['held'] : [])];
  expect(Object.keys(origin ?? {}).filter(key => !allowed.includes(key))).toEqual([]);
  expect(typeof origin?.held).toBe(origin && hostHolds ? 'function' : 'undefined');
  return origin;
}

describe('Windows Live client: the shared tab on the first offer is the host\'s exact shape, and a press that shared nothing never sends a grant', () => {
  it('a call that shares nothing never sends a grant, even one its port answers with: the offer is exactly {type, sdp}, and a context offered later on that call is refused before the wire', async () => {
    const resolve = vi.fn(async (): Promise<Frame | undefined> => originNamed(windowsClient, tabOne, tabGrant));
    const w = await world({}, undefined, { shared: () => undefined, resolve, revoke() {} });
    await enterLive(w);
    expect(w.tap.sent).toEqual([{ type: 'jarvis.live.offer', sdp: expect.stringContaining('v=0') }]);
    expect(Object.keys(w.tap.sent[0]!)).toEqual(['type', 'sdp']);
    // Where the host takes an origin, the port is asked where Dan is; its answer carries a grant he never gave, so nothing of it is sent.
    expect(resolve).toHaveBeenCalledTimes(hostAdvertises ? 1 : 0);

    // A call that began with no context is never given one (a host that does not take it would end the call), and a host that did not say it takes one is never sent one.
    const sent = w.tap.sent.length;
    await expect(w.transport.offer(offerSdp(2), desktopOf(windowsClient))).rejects.toThrow(hostAdvertises ? liveRefusals.invalidOffer : liveRefusals.noContext);
    expect(w.tap.sent).toHaveLength(sent);
    expect(w.transport.state()).toMatchObject({ phase: 'live', bound: true });
    expect(await w.transport.offer(offerSdp(2))).toMatchObject({ status: 'ready' });
    expect(Object.keys(w.tap.sent.at(-1)!)).toEqual(['type', 'sdp']);
    await w.trial.stop();
  }, TEST_MS);

  it('an origin the feed cannot name is left out: the call starts and the result says Live cannot move the app', async () => {
    const w = await world({}, undefined, { shared: () => undefined, resolve: async () => { throw new Error('Windows is reconnecting.'); }, revoke() {} });
    await enterLive(w, hostAdvertises ? { windows: 'unavailable' } : {});
    expect(Object.keys(w.tap.sent[0]!)).toEqual(['type', 'sdp']);
    await w.trial.stop();
  }, TEST_MS);

  it.each([
    ['says nothing', silent, false, false],
    ['says it does not', { windowsContext: false, windowsUnshare: false }, false, false],
    ['says only that it takes the shared page (b871710ab)', contextOnly, true, false],
    ['says only that it takes the share back', unshareOnly, false, true],
    ['says both', advertising, true, true],
  ])('the entry frame of a host that %s is read once, and a tab is shared only when it says both', async (_name, hostEntry, context, unshare) => {
    const w = await world({}, undefined, undefined, hostEntry);
    expect(await w.transport.start()).toEqual({ status: 'entry', windowsContext: context, windowsUnshare: unshare, shares: hostShareKinds, ...reserveKey });
    // A host that does not say it takes the page refuses a context here, before the wire, and one that cannot take the share back refuses a grant: it never sees a key it may end the call for.
    if (!context) {
      await expect(w.transport.offer(offerSdp(1), sharedOf(windowsClient))).rejects.toThrow(liveRefusals.noContext);
      await expect(w.transport.offer(offerSdp(1), desktopOf(windowsClient))).rejects.toThrow(liveRefusals.noContext);
    } else if (!unshare) {
      await expect(w.transport.offer(offerSdp(1), sharedOf(windowsClient))).rejects.toThrow(liveRefusals.noShare);
    }
    expect(w.tap.sent).toEqual([]);
    // Nothing to take back is asked of a host that cannot: no frame is written, and the answer says why.
    if (!unshare) {
      expect(await w.transport.unshare()).toEqual({ status: 'rejected', reason: 'unsupported', local: true });
      expect(w.tap.sent).toEqual([]);
    }
    await w.transport.end();
  }, TEST_MS);

  it.each([
    ...['windowsContext', 'windowsUnshare'].flatMap(flag => [['the text yes', 'yes'], ['the number 1', 1], ['null', null], ['a list', [true]]].map(([name, value]) => [flag, name, value] as const)),
    ...[['the text screen', 'screen'], ['null', null], ['a source it does not take', ['window']], ['a source twice', ['screen', 'screen']]].map(([name, value]) => ['shares', name, value] as const),
  ])(
    'an entry whose %s is %s is a malformed entry: the call ends as failed and no offer is sent', async (flag, _name, value) => {
      const w = await world({}, undefined, undefined, { [flag]: value });
      expect(await w.transport.start()).toEqual({ status: 'ended', reason: 'failed' });
      expect(offersSent(w)).toEqual([]);
      expect(w.transport.state().bound).toBe(false);
    }, TEST_MS);

  it.each([
    ['a desktop origin', desktopOf(windowsClient), desktopOf(windowsClient)],
    ['a widget origin', { windowsOrigin: { sessionId: windowsClient.toUpperCase(), surface: 'widget' } }, { windowsOrigin: { sessionId: windowsClient.toUpperCase(), surface: 'widget' } }],
    ['a shared browser tab', sharedOf(windowsClient), sharedOf(windowsClient)],
    ['a browser tab that is not shared', { windowsOrigin: { sessionId: windowsClient, surface: 'browser', tabId: tabOne } }, { windowsOrigin: { sessionId: windowsClient, surface: 'browser', tabId: tabOne } }],
    ['an origin with words the host never reads', { ...desktopOf(windowsClient), ownerId, jarvisSessionId: 'x', windowsTabGrant: undefined }, desktopOf(windowsClient)],
  ])('%s is sent as the host reads it, as a fresh object with the known fields only', (_name, context, wire) => {
    const frame = offerFrame(BAD_SDP, context);
    expect(frame).toEqual({ type: 'jarvis.live.offer', sdp: BAD_SDP, ...wire });
    expect(frame.windowsOrigin).not.toBe((context as Frame).windowsOrigin);
    expect(contextKey(context)).toEqual(contextKey(wire));
  });

  it.each([
    ['an app session that is not a UUID', { windowsOrigin: { sessionId: 'not-a-uuid', surface: 'desktop' } }],
    ['an origin that says who it belongs to', { windowsOrigin: { sessionId: windowsClient, surface: 'desktop', ownerId } }],
    ['an origin of another surface', { windowsOrigin: { sessionId: windowsClient, surface: 'phone' } }],
    ['a desktop origin that names a tab', { windowsOrigin: { sessionId: windowsClient, surface: 'desktop', tabId: tabOne } }],
    ['a browser origin with no tab', { windowsOrigin: { sessionId: windowsClient, surface: 'browser' } }],
    ['a browser origin with a tab that is not a web tab', { windowsOrigin: { sessionId: windowsClient, surface: 'browser', tabId: 'tab-1' } }],
    ['a share with no origin', { windowsTabGrant: tabGrant }],
    ['a share on a desktop origin', { ...desktopOf(windowsClient), windowsTabGrant: tabGrant }],
    ['a share that is not a grant', { ...sharedOf(windowsClient), windowsTabGrant: 'share-grant-1' }],
    ['an origin that is a list', { windowsOrigin: [windowsClient] }],
    ['a context that is a list', [desktopOf(windowsClient)]],
    ['a context that is text', 'desktop'],
  ])('%s is not a context the client will send: nothing is built and nothing is written to the wire', (_name, context) => {
    expect(offerContext(context)).toBeNull();
    expect(offerFrame(BAD_SDP, context)).toBeNull();
    expect(contextKey(context)).toBeUndefined();
  });

  it('a context that names nothing is no context: the offer is exactly {type, sdp}', () => {
    for (const context of [undefined, {}, { windowsOrigin: undefined, windowsTabGrant: undefined }]) {
      expect(offerContext(context)).toBeUndefined();
      expect(offerFrame(BAD_SDP, context)).toEqual({ type: 'jarvis.live.offer', sdp: BAD_SDP });
    }
  });

  // Merged host 2b0cd93e3: `share` is declared exactly when the SDP carries an active video section, so neither a video the host would refuse nor a share that does not exist is ever built.
  it.each([
    ['audio only, nothing shared', BAD_SDP, undefined, { type: 'jarvis.live.offer', sdp: BAD_SDP }],
    ['a video section and the screen', BAD_SDP + 'm=video 9 UDP/TLS/RTP/SAVPF 96\r\n', 'screen', { type: 'jarvis.live.offer', sdp: BAD_SDP + 'm=video 9 UDP/TLS/RTP/SAVPF 96\r\n', share: 'screen' }],
    ['a video section and the camera', BAD_SDP + 'm=video 9 UDP/TLS/RTP/SAVPF 96\r\n', 'camera', { type: 'jarvis.live.offer', sdp: BAD_SDP + 'm=video 9 UDP/TLS/RTP/SAVPF 96\r\n', share: 'camera' }],
    ['a video section Dan turned off and nothing shared', BAD_SDP + 'm=video 0 UDP/TLS/RTP/SAVPF 96\r\n', undefined, { type: 'jarvis.live.offer', sdp: BAD_SDP + 'm=video 0 UDP/TLS/RTP/SAVPF 96\r\n' }],
    ['audio only and the screen', BAD_SDP, 'screen', null],
    ['a video section and no declaration', BAD_SDP + 'm=video 9 UDP/TLS/RTP/SAVPF 96\r\n', undefined, null],
    ['a video section Dan turned off and the screen', BAD_SDP + 'm=video 0 UDP/TLS/RTP/SAVPF 96\r\n', 'screen', null],
    ['a video section and a source that is not one', BAD_SDP + 'm=video 9 UDP/TLS/RTP/SAVPF 96\r\n', 'window', null],
    ['a video section and the null source', BAD_SDP + 'm=video 9 UDP/TLS/RTP/SAVPF 96\r\n', null, null],
  ])('%s: the offer declares exactly what the SDP carries', (_name, sdp, share, wire) => {
    const frame = offerFrame(sdp, undefined, share as never);
    expect(frame).toEqual(wire);
    if (frame) expect(Object.keys(frame)).toEqual(Object.keys(wire!));
  });

  it('a shared tab and a screen share travel on the same first offer, as the host reads it', () => {
    const sdp = BAD_SDP + 'm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';
    expect(offerFrame(sdp, sharedOf(windowsClient), 'screen')).toEqual({ type: 'jarvis.live.offer', sdp, ...sharedOf(windowsClient), share: 'screen' });
  });

  it.each([
    ['throws', async (): Promise<Frame | undefined> => { throw new Error('the port failed'); }, []],
    ['answers nothing', async (): Promise<Frame | undefined> => undefined, []],
    ['answers no origin', async (): Promise<Frame | undefined> => ({ grant: tabGrant }), []],
    ['answers a desktop origin, which is not the tab Dan shared', async (): Promise<Frame | undefined> => originNamed(windowsClient), []],
    ['answers the shared tab with no grant', async (): Promise<Frame | undefined> => originNamed(windowsClient, tabOne), []],
    ['answers another tab than the one Dan shared', async (): Promise<Frame | undefined> => originNamed(windowsClient, tabTwo, tabGrant), [[tabTwo, tabGrant]]],
  ])('a shared tab whose context %s is an honest refusal before the offer: nothing is sent, nothing is retried without it, the grant it came with is released once, and nothing else starts', async (_name, resolve, expected) => {
    const asked = { count: 0 };
    const released: unknown[] = [];
    // SIMULATED: a host that advertises (the flag forced on this entry), which is safe on any host because nothing is ever offered to it.
    const w = await world({}, undefined, { shared: () => sharedTab(), resolve: async () => { asked.count += 1; return resolve(); }, revoke: (...args) => { released.push(args); }, holds: () => true }, advertising);
    w.trial.arm();
    expect(await w.trial.start()).toEqual({ status: 'refused', reason: 'windows_context_unavailable' });
    expect(asked.count).toBe(1);
    expect(w.tap.sent.map(frame => String(frame.type))).toEqual(['jarvis.live.end']);
    expect(w.peer.closes).toBe(1);
    expect(released).toEqual(expected);
    expect(w.trial.mode()).toBe('idle');
    expect(w.realtime.start).not.toHaveBeenCalled();
    expect(w.harness.service.creates).toEqual([]);
    expect(w.transport.state().bound).toBe(false);
  }, TEST_MS);

  it.each([
    ['says nothing (an older host)', silent],
    ['says only that it takes the shared page (b871710ab)', contextOnly],
    ['says only that it takes the share back', unshareOnly],
  ])('a share on a host that %s is the ordinary call: exactly {type, sdp}, no context is asked for, nothing is held, Dan is told it is unavailable, and there is nothing to take back', async (_name, hostEntry) => {
    const resolve = vi.fn(async (): Promise<Frame | undefined> => originNamed(windowsClient, tabOne, tabGrant));
    const released: unknown[] = [];
    // SIMULATED: an older host, which is the entry frame of the host under test with a flag removed (the strict host really ends a call for an extra key; the call here stays up).
    const w = await world({}, undefined, { shared: () => sharedTab(), resolve, revoke: (...args) => { released.push(args); }, holds: () => true }, hostEntry);
    await enterLive(w, { sharing: 'unavailable' });
    expect(resolve).not.toHaveBeenCalled();
    expect(offersSent(w)).toEqual([{ type: 'jarvis.live.offer', sdp: expect.stringContaining('v=0') }]);
    expect(Object.keys(offersSent(w)[0]!)).toEqual(['type', 'sdp']);
    expect(nothingMade(w)).toEqual([1, 1, 1]);
    // The panel stopping a share Live never took changes nothing: no frame, no release, the call goes on.
    expect(await w.trial.shareChanged()).toEqual({ status: 'none' });
    expect(w.tap.sent.map(frame => String(frame.type))).toEqual(['jarvis.live.offer']);
    await w.trial.stop();
    expect(released).toEqual([]);
    expectNoAuthority(w);
  }, TEST_MS);

  it('a port that cannot say whether the panel still shares the tab never offers one: the share is unavailable and nothing is asked or sent', async () => {
    const resolve = vi.fn(async (): Promise<Frame | undefined> => originNamed(windowsClient, tabOne, tabGrant));
    const w = await world({}, undefined, { shared: () => sharedTab(), resolve, revoke() {} }, advertising);
    await enterLive(w, { sharing: 'unavailable' });
    expect(resolve).not.toHaveBeenCalled();
    expect(offersSent(w)).toEqual([{ type: 'jarvis.live.offer', sdp: expect.stringContaining('v=0') }]);
    await w.trial.stop();
  }, TEST_MS);

  it('a context the wire module refuses is never sent, and the share it came with is released once', async () => {
    const released: unknown[] = [];
    const w = await world({}, undefined, { shared: () => sharedTab(), resolve: async () => originNamed('not-a-uuid', tabOne, tabGrant), revoke: (...args) => { released.push(args); }, holds: () => true }, advertising);
    w.trial.arm();
    expect(await w.trial.start()).toEqual({ status: 'refused', reason: 'offer_refused' });
    expect(offersSent(w)).toEqual([]);
    expect(w.tap.sent.map(frame => String(frame.type))).toEqual(['jarvis.live.end']);
    expect(released).toEqual([[tabOne, tabGrant]]);
    expect(w.peer.closes).toBe(1);
    expect(w.trial.mode()).toBe('idle');
  }, TEST_MS);

  it('Stop while the context is being resolved ends the start: no offer is sent and the share the press named is released once', async () => {
    const released: unknown[] = [];
    let answer!: (value: Frame) => void;
    const w = await world({}, undefined, { shared: () => sharedTab(), resolve: () => new Promise<Frame>(resolve => { answer = resolve; }), revoke: (...args) => { released.push(args); }, holds: () => true }, advertising);
    w.trial.arm();
    const starting = w.trial.start();
    await until(() => answer !== undefined, 'the context to be asked for');
    const stopped = w.trial.stop();
    answer(originNamed(windowsClient, tabOne, tabGrant));
    expect(await starting).toEqual({ status: 'ended', mode: 'starting' });
    await stopped;
    expect(offersSent(w)).toEqual([]);
    expect(released).toEqual([[tabOne, tabGrant]]);
    expect(w.trial.mode()).toBe('idle');
    expect(w.harness.service.creates).toEqual([]);
  }, TEST_MS);
});

// The page half alone, on a stub of `jarvisLive` (SIMULATED: every host answer): the sharing row is drawn only for what the host took, and a refused page is never retried without it.
describe('Windows Live trial: the page shows the shared tab only when the host took it, and never starts Live again without it', () => {
  function page(result: Frame, tab: Frame | null | undefined = { id: tabOne, title: 'Tab one' }) {
    const patches: Frame[] = [];
    const errors: string[] = [];
    const shared: Array<Frame | null> = [];
    const live = { providePeer() {}, start: vi.fn(async () => result), stop: vi.fn(async () => ({ status: 'ended' })), state: async () => ({ mode: 'live' }), settleFromHistory: async () => ({ verdicts: [] }) };
    const track = { enabled: true, stop() {} };
    const controller = createLiveVoice({
      live, prepareMicrophone: async () => tab, openMicrophone: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }), createPeer: () => ({ setMuted() {}, muted: () => false, close() {} }),
      callbacks: { patch: (values: Frame) => { patches.push(values); }, status: () => undefined, ended: () => undefined, error: (message: string) => { if (message) errors.push(message); }, shared: (value: Frame | null) => { shared.push(value); } },
      after: () => () => undefined,
    });
    return { controller, live, patches, errors, shared };
  }

  it('gives the sharing row only for a call that says `taken` with the tab the press shared, and takes it back with the call', async () => {
    const taken = page({ status: 'started', mode: 'live', video: false, sharing: 'taken' });
    expect(await taken.controller.start()).toBe('live');
    expect(taken.shared).toEqual([{ id: tabOne, title: 'Tab one' }]);
    taken.controller.stop();
    expect(taken.shared).toEqual([{ id: tabOne, title: 'Tab one' }, null]);

    // No share, a tab the page cannot name, and a call that did not take it draw no row.
    for (const [result, tab] of [[{ status: 'started', mode: 'live', video: false }, { id: tabOne, title: 'Tab one' }], [{ status: 'started', mode: 'live', video: false, sharing: 'taken' }, null], [{ status: 'started', mode: 'live', video: false, sharing: 'taken' }, { id: tabOne }]] as const) {
      const none = page({ ...result }, tab as Frame | null);
      expect(await none.controller.start()).toBe('live');
      none.controller.stop();
      expect(none.shared).toEqual([]);
    }
  }, TEST_MS);

  it('a host that cannot take the shared page leaves the call ordinary and says so, with no row, and a refused page shows its own message and starts nothing else', async () => {
    const unavailable = page({ status: 'started', mode: 'live', video: false, sharing: 'unavailable' });
    expect(await unavailable.controller.start()).toBe('live');
    expect(unavailable.shared).toEqual([]);
    expect(unavailable.patches.filter(values => 'liveNote' in values).at(-1)?.liveNote).toBe(liveMessages.sharingUnavailable);
    expect(unavailable.errors).toEqual([]);

    // A call that started without Dan's Windows origin says that Live cannot control the app.
    const unplaced = page({ status: 'started', mode: 'live', video: false, windows: 'unavailable' });
    expect(await unplaced.controller.start()).toBe('live');
    expect(unplaced.patches.filter(values => 'liveNote' in values).at(-1)?.liveNote).toBe(liveMessages.windowsUnavailable);
    expect(unplaced.errors).toEqual([]);

    const refused = page({ status: 'refused', reason: 'windows_context_unavailable' });
    expect(await refused.controller.start()).toBe('failed');
    expect(refused.errors).toEqual([liveMessages.context]);
    expect(refused.shared).toEqual([]);
    expect(refused.live.start).toHaveBeenCalledTimes(1);
    expect(refused.controller.active()).toBe(false);
  }, TEST_MS);

  it('a call the host closed because it could not confirm the unshare ends on the page with its own message and the row goes with it; the call is not started again', async () => {
    const taken = page({ status: 'started', mode: 'live', video: false, sharing: 'taken' });
    expect(await taken.controller.start()).toBe('live');
    expect(taken.shared).toEqual([{ id: tabOne, title: 'Tab one' }]);
    // SIMULATED: main's own event, with main idle by then.
    taken.live.state = async () => ({ mode: 'idle' });
    taken.controller.receive({ type: 'live.ended', reason: 'unshare_failed' });
    await until(() => !taken.controller.active(), 'the call to end on the page');
    expect(taken.errors).toEqual([liveMessages.unshare]);
    expect(taken.shared.at(-1)).toBeNull();
    expect(taken.live.start).toHaveBeenCalledTimes(1);
  }, TEST_MS);
});

describe('Windows Live client: continuous video the host does not take, or the client does not declare', () => {
  const videoSdp = BAD_SDP + 'm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';
  // SIMULATED: the entry frame (`shares` bent) and the peer's offer. Nothing reaches the wire, so these run on every host: the device may declare only a source the host's entry takes, and only with the video it really holds.
  it.each([
    ['a host that takes no video', undefined, videoSdp, 'screen', 'offer_failed'],
    ['a host that takes only the camera', ['camera'], videoSdp, 'screen', 'offer_failed'],
    ['a screen declared with no video section', ['camera', 'screen'], BAD_SDP, 'screen', 'offer_refused'],
    ['a video section with no declaration', ['camera', 'screen'], videoSdp, undefined, 'offer_refused'],
  ])('%s: the call is refused before the wire, nothing is offered and the device is closed once', async (_name, shares, sdp, share, reason) => {
    const w = await world({}, undefined, undefined, { shares, reserveVideo: undefined });
    w.state.sdp = () => ({ sdp, ...(share ? { share } : {}) });
    w.trial.arm();
    expect(await w.trial.start()).toEqual({ status: 'refused', reason });
    expect(w.peer.asked).toEqual([{ shares: shares ?? [] }]);
    expect(offersSent(w)).toEqual([]);
    expect(w.peer.closes).toBe(1);
    expect(w.trial.mode()).toBe('idle');
    expect(w.harness.service.creates).toEqual([]);
  }, TEST_MS);

  it('a host that says nothing of video gets the ordinary audio offer even when Dan selected a screen: no video section, no declaration, the feed stays his own and Dan is told', async () => {
    const c = await chain({ entry: { shares: undefined } });
    const r = renderer(c, { video: 'screen' });
    expect(await r.controller.start()).toBe('live');
    expect(r.offers()).toEqual([{ type: 'jarvis.live.offer', sdp: expect.stringContaining('v=0') }]);
    expect(Object.keys(r.offers()[0]!)).toEqual(['type', 'sdp']);
    expect(r.offers()[0]!.sdp).not.toContain('m=video');
    expect(r.pcs[0].transceivers.map(({ track, kind }) => track?.kind ?? kind)).toEqual(['audio']);
    expect(r.share()).toBeNull();
    expect(r.note()).toBe(liveMessages.videoUnavailable);
    expect(await c.live.state()).toMatchObject({ mode: 'live' });
    r.controller.stop();
    await quiet();
    expect(r.selected.feed!.track.stops).toBe(0);
    expect(r.errors).toEqual([]);
  }, TEST_MS);
});

// The merged host (2b0cd93e3): its entry advertises `shares: ['camera', 'screen']` and the first offer declares the ONE source Dan is sharing. The renderer is the REAL controller and peer over a fake RTCPeerConnection and a fake capture
// (the feed Dan selected before the press), through the real preload and main, against the real host. SIMULATED: the capture, the peer connection, and the host's own revoke frame (the real host sends one only when it refuses a `started` or withdraws a
// declaration, which nothing in the host does for a running call). Never proven here: a real capture, real media reaching Foundry, and whether the model perceives it.
describe.skipIf(!hostVideo)('Windows Live client: continuous video against the real host', () => {
  const shares = (w: World) => w.tap.sent.filter(frame => frame.type === 'jarvis.live.share');
  const results = (w: World) => w.tap.received.filter(frame => frame.type === 'jarvis.live.control.result');
  const ready = async (r: ReturnType<typeof renderer>) => { expect(await r.controller.start()).toBe('live'); await until(() => r.voiceText() === 'ready', 'typed ready on the page'); };
  // A call that reserved no video: on a host that advertises the reservation the entry is bent so the client never asks for it, which is the unreserved call exactly as before.
  const unreserved = hostReserve ? { entry: { reserveVideo: undefined } } : {};

  it('the screen Dan selected before the press is in the one offer with its declaration, the host negotiates it, and the row says it runs until the call ends and the capture stops', async () => {
    const c = await chain();
    const r = renderer(c, { video: 'screen' });
    await ready(r);
    expect(r.offers()).toEqual([{ type: 'jarvis.live.offer', sdp: expect.stringContaining('m=video 9 '), share: 'screen', ...reserveKey }]);
    expect(r.pcs[0].transceivers.map(({ track, init }) => [track!.kind, init.direction])).toEqual([['audio', 'sendrecv'], ['video', 'sendonly']]);
    expect(r.share()).toEqual({ source: 'screen', label: 'Shared screen', state: 'running' });
    expect(r.errors).toEqual([]);
    expectNoAuthority(c.w, r.patches, r.errors, c.seen);
    const feed = r.selected.feed!;
    expect(feed.track.readyState).toBe('live');
    r.controller.stop();
    await quiet();
    expect(feed.track.readyState).toBe('ended');
    expect(feed.stops).toBe(1);
    expect(r.share()).toBeNull();
  }, TEST_MS);

  it('a camera is declared as the camera, and a feed that is not live is no video at all', async () => {
    const c = await chain();
    const camera = renderer(c, { video: 'camera' });
    await ready(camera);
    expect(camera.offers()).toEqual([{ type: 'jarvis.live.offer', sdp: expect.stringContaining('m=video 9 '), share: 'camera', ...reserveKey }]);
    expect(camera.share()).toEqual({ source: 'camera', label: 'Camera', state: 'running' });
    camera.controller.stop();
    await quiet();

    const ended = renderer(c, { video: 'screen' });
    ended.selected.feed!.track.stop();
    await ready(ended);
    // A feed that is not live is no video: on a host that reserves video the offer still keeps its empty video section, on any other it is the audio offer.
    expect(ended.offers().at(-1)).toEqual({ type: 'jarvis.live.offer', sdp: hostReserve ? expect.stringContaining('m=video 9 ') : expect.not.stringContaining('m=video'), ...reserveKey });
    expect(ended.share()).toBeNull();
    ended.controller.stop();
    await quiet();
  }, TEST_MS);

  it('Dan\'s Stop ends the capture on this PC before the host is told, the call stays, a feed of another source resumes nothing, and a new capture of the same screen resumes in the same epoch', async () => {
    const c = await chain(unreserved);
    const { w } = c;
    const r = renderer(c, { video: 'screen' });
    await ready(r);
    const grant = w.harness.binds.at(-1)!.grant;
    const feed = r.selected.feed!;

    await r.controller.stopVideo();
    expect(feed.track.readyState).toBe('ended');
    expect(r.share()).toEqual({ source: 'screen', label: 'Shared screen', state: 'stopped' });
    expect(shares(w)).toEqual([expect.objectContaining({ type: 'jarvis.live.share', source: 'screen', state: 'stopped', jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch: 1 })]);
    expect(w.tap.order.indexOf('capture.stop')).toBeGreaterThan(-1);
    expect(w.tap.order.indexOf('capture.stop')).toBeLessThan(w.tap.order.indexOf('frame:jarvis.live.share'));
    await until(() => results(w).length === 1, 'the stop result');
    expect(results(w)[0]!.result).toMatchObject({ status: 'applied' });
    // The call stays: nothing was stopped or ended, and Dan can still talk.
    expect(await c.live.state()).toMatchObject({ mode: 'live' });
    expect(r.counts.ended).toBe(0);
    expect(w.tap.sent.some(frame => frame.type === 'jarvis.live.hangup' || frame.type === 'jarvis.live.end')).toBe(false);
    expect(await r.controller.sendText(id(1), 'Still here?')).toMatchObject({ status: 'accepted' });

    // A camera is not the screen the call declared: it is stopped, nothing is sent and the row stays stopped.
    const wrong = r.makeFeed('camera');
    await r.controller.startVideo(wrong);
    expect(wrong.stops).toBe(1);
    expect(shares(w)).toHaveLength(1);
    expect(r.share()!.state).toBe('stopped');
    expect(r.note()).toBe(liveMessages.videoSource);

    const next = r.makeFeed('screen');
    await r.controller.startVideo(next);
    expect(r.share()).toEqual({ source: 'screen', label: 'Shared screen', state: 'running' });
    expect(r.replaced).toEqual([null, next.track]);
    expect(shares(w).map(frame => [frame.source, frame.state, frame.epoch])).toEqual([['screen', 'stopped', 1], ['screen', 'started', 1]]);
    expect(w.tap.sent.filter(frame => frame.type === 'jarvis.live.offer')).toHaveLength(1);
    await until(() => results(w).length === 2, 'the resume result');
    expect(results(w)[1]!.result).toMatchObject({ status: 'applied' });
    expect(next.track.readyState).toBe('live');

    r.controller.stop();
    await quiet();
    expect(next.track.readyState).toBe('ended');
  }, TEST_MS);

  it('a feed that ends by itself (the window closed, the picker\'s own stop) is the same Stop', async () => {
    const c = await chain();
    const r = renderer(c, { video: 'screen' });
    await ready(r);
    const feed = r.selected.feed!;
    feed.track.stop();
    r.controller.videoEnded(feed);
    await until(() => shares(c.w).length === 1, 'the stop frame');
    expect(r.share()!.state).toBe('stopped');
    expect(shares(c.w)[0]).toMatchObject({ source: 'screen', state: 'stopped' });
    await until(() => results(c.w).length === 1, 'the stop result');
    expect(results(c.w)[0]!.result).toMatchObject({ status: 'applied' });
    r.controller.stop();
    await quiet();
  }, TEST_MS);

  it('Stop ends the capture and nothing else: running provider work keeps running, no stop frame is sent for it, and the host cuts nothing of the call', async () => {
    const c = await chain();
    const { w } = c;
    const r = renderer(c, { video: 'screen' });
    await ready(r);
    const sid = w.harness.sid();
    w.harness.voiceAsk(sid, 'delegation-1', 'call-1');
    await until(() => w.harness.started.length === 1, 'the provider work turn');
    await until(() => r.rows().some(row => row.key === 'provider:call-1:delegation-1' && row.phase === 'running'), 'the work line');
    const feed = r.selected.feed!;
    const sent = w.tap.sent.length;

    await r.controller.stopVideo();
    expect(feed.track.readyState).toBe('ended');
    expect(w.tap.sent.slice(sent).map(frame => frame.type)).toEqual(['jarvis.live.share']);
    expect(w.tap.sent.some(frame => String(frame.type).startsWith('jarvis.live.stop'))).toBe(false);
    await until(() => results(w).length === 1, 'the stop result');
    expect(w.harness.started[0]!.signal.aborted).toBe(false);
    expect(r.rows().map(row => [row.key, row.phase])).toEqual([['provider:call-1:delegation-1', 'running']]);
    expect(await c.live.state()).toMatchObject({ mode: 'live' });

    w.harness.held.get('call-1')!('Done.');
    await until(() => r.rows().length === 0, 'the work to finish on its own');
    r.controller.stop();
    await quiet();
  }, TEST_MS);

  it('a Stop the host never confirms still ends the capture on this PC first, and Dan is told that Jarvis did not confirm it', async () => {
    const c = await chain();
    const { w } = c;
    const r = renderer(c, { video: 'screen' });
    await ready(r);
    const feed = r.selected.feed!;
    const dropped = w.tap.dropped;
    w.tap.dropNext('jarvis.live.control.result');
    const stopping = r.controller.stopVideo();
    await until(() => w.tap.dropped === dropped + 1, 'the confirmation to be lost');
    expect(feed.track.readyState).toBe('ended');
    expect(r.share()).toEqual({ source: 'screen', label: 'Shared screen', state: 'stopped' });
    w.clock.advance(5000);
    await stopping;
    expect(r.note()).toBe(liveMessages.videoStopUnconfirmed);
    expect(feed.stops).toBe(1);
    expect(await c.live.state()).toMatchObject({ mode: 'live' });
    r.controller.stop();
    await quiet();
  }, TEST_MS);

  it('the host withdraws consent for the screen: the capture stops at once, the host is answered with `stopped` and never `started`, the call stays, and only a new call that declares the screen shares again', async () => {
    const c = await chain(unreserved);
    const { w } = c;
    const r = renderer(c, { video: 'screen' });
    await ready(r);
    const grant = w.harness.binds.at(-1)!.grant;
    const feed = r.selected.feed!;

    // SIMULATED host frame: the contract's own `jarvis.live.share.revoke`, stamped with this call.
    w.tap.inject({ type: 'jarvis.live.share.revoke', source: 'screen', reason: 'dan_stopped_sharing', jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch: 1 });
    await until(() => r.share()?.state === 'revoked', 'the share to be revoked on the page');
    expect(feed.track.readyState).toBe('ended');
    expect(feed.stops).toBe(1);
    expect(r.note()).toBe(liveMessages.videoRevoked);
    await until(() => shares(w).length === 1, 'the acknowledgement');
    expect(shares(w)).toEqual([expect.objectContaining({ source: 'screen', state: 'stopped', epoch: 1 })]);

    // Dan's feed after the revoke is no resume, and the transport refuses a `started` for a revoked source before the wire.
    await r.controller.startVideo(r.makeFeed('screen'));
    expect(await c.live.share('screen', 'started')).toEqual({ status: 'rejected', reason: 'revoked', local: true });
    expect(shares(w).filter(frame => frame.state === 'started')).toEqual([]);
    expect(r.share()!.state).toBe('revoked');
    expect(await c.live.state()).toMatchObject({ mode: 'live' });
    expect(r.counts.ended).toBe(0);
    expect(await r.controller.sendText(id(1), 'Still here?')).toMatchObject({ status: 'accepted' });

    // Sharing again takes a fresh offer: a new call declares the screen again and the host takes `started` for it.
    r.controller.stop();
    await quiet();
    const again = renderer(c, { video: 'screen' });
    await ready(again);
    expect(w.tap.sent.filter(frame => frame.type === 'jarvis.live.offer')).toHaveLength(2);
    expect(again.offers().at(-1)).toEqual({ type: 'jarvis.live.offer', sdp: expect.stringContaining('m=video 9 '), share: 'screen' });
    expect(again.share()!.state).toBe('running');
    expect(await c.live.share('screen', 'started')).toMatchObject({ status: 'applied' });
    again.controller.stop();
    await quiet();
  }, TEST_MS);

  it('a `started` the host does not permit is refused by the host, which tells the device to drop it: the revoke reaches the controller, which acknowledges it and never resumes', async () => {
    const c = await chain(unreserved);
    const { w } = c;
    const r = renderer(c, { video: 'screen' });
    await ready(r);
    // The real host: this offer declared the screen only, so the camera is not Dan's consent.
    expect(await c.live.share('camera', 'started')).toMatchObject({ status: 'rejected', reason: 'video_not_permitted' });
    await until(() => shares(w).some(frame => frame.state === 'stopped' && frame.source === 'camera'), 'the acknowledgement of the revoke');
    expect(w.tap.received.some(frame => frame.type === 'jarvis.live.share.revoke' && frame.source === 'camera')).toBe(true);
    expect(shares(w).filter(frame => frame.state === 'started').map(frame => frame.source)).toEqual(['camera']);
    expect(r.share()).toEqual({ source: 'screen', label: 'Shared screen', state: 'running' });
    expect(await c.live.share('camera', 'started')).toEqual({ status: 'rejected', reason: 'revoked', local: true });
    expect(await c.live.state()).toMatchObject({ mode: 'live' });
    expect(r.counts.ended).toBe(0);
    r.controller.stop();
    await quiet();
  }, TEST_MS);
});

// Backend `0bd7fdf63` (main `515948461`) and `5a0e48aaa`: a host whose entry advertises `reserveVideo` takes an offer that keeps a send-only video section with no capture, and then lets Dan choose camera or screen at any moment of the call. SIMULATED: the capture (fake tracks), the peer connection
// (`FakePc`) and the host's own revoke frame, as above; the host, the transport, the owner service and the controller are real. The device announces `started` and the host applies it BEFORE a capture is attached, so nothing leaves this PC unchosen. Never proven here: that the
// real Foundry call accepts an unused send-only video section or a swapped track, a real capture, and whether the model perceives it.
describe.skipIf(!hostReserve)('Windows Live client: video chosen in the middle of a call, against the real host that reserves it', () => {
  const shares = (w: World) => w.tap.sent.filter(frame => frame.type === 'jarvis.live.share');
  const results = (w: World) => w.tap.received.filter(frame => frame.type === 'jarvis.live.control.result');
  const ready = async (r: ReturnType<typeof renderer>) => { expect(await r.controller.start()).toBe('live'); await until(() => r.voiceText() === 'ready', 'typed ready on the page'); };
  const sent = (w: World) => shares(w).map(frame => [frame.source, frame.state]);

  it('with no picture chosen the one offer keeps an empty video section and says so, the host negotiates it, and nothing is captured or sent until Dan chooses', async () => {
    const c = await chain();
    const r = renderer(c);
    await ready(r);
    expect(r.offers()).toEqual([{ type: 'jarvis.live.offer', sdp: expect.stringContaining('m=video 9 '), reserveVideo: true }]);
    expect(r.pcs[0].transceivers).toEqual([{ track: r.streams[0]!.track, init: { direction: 'sendrecv', streams: [r.streams[0]] } }, { kind: 'video', init: { direction: 'sendonly' } }]);
    expect(r.share()).toBeNull();
    expect(r.choices()).toEqual(['camera', 'screen']);
    expect({ microphones: r.streams.length, peers: r.pcs.length, captures: r.replaced.length, shares: shares(c.w).length }).toEqual({ microphones: 1, peers: 1, captures: 0, shares: 0 });
    // `ready.video` is negotiation only: the host took the section, nothing is shared, so a Stop has nothing to end and tells the host nothing.
    await r.controller.stopVideo();
    expect(shares(c.w)).toEqual([]);
    expect(c.w.tap.order).not.toContain('capture.stop');
    expect(c.w.tap.order).not.toContain('capture.detach');
    expect(r.share()).toBeNull();
    expect(r.errors).toEqual([]);
    expectNoAuthority(c.w, r.patches, r.errors, c.seen);
    r.controller.stop();
    await quiet();
  }, TEST_MS);

  it('Dan chooses the camera: the host is told first and applies it, only then is the capture attached; Stop ends the track, detaches it and only then tells the host; the screen can be chosen next in the same call', async () => {
    const c = await chain();
    const { w } = c;
    const r = renderer(c);
    await ready(r);

    const camera = r.makeFeed('camera');
    await r.controller.startVideo(camera);
    expect(r.share()).toEqual({ source: 'camera', label: 'Camera', state: 'running' });
    expect(sent(w)).toEqual([['camera', 'started']]);
    expect(w.tap.order.indexOf('frame:jarvis.live.share')).toBeLessThan(w.tap.order.indexOf('capture.attach'));
    expect(r.replaced).toEqual([camera.track]);
    await until(() => results(w).length === 1, 'the start result');
    expect(results(w)[0]!.result).toMatchObject({ status: 'applied' });
    expect(w.tap.sent.filter(frame => frame.type === 'jarvis.live.offer')).toHaveLength(1);

    await r.controller.stopVideo();
    expect(camera.track.readyState).toBe('ended');
    expect(r.replaced).toEqual([camera.track, null]);
    // Stop ends the track first, then detaches it, and only then is `stopped` written.
    expect(w.tap.order.indexOf('capture.stop')).toBeGreaterThan(w.tap.order.indexOf('capture.attach'));
    expect(w.tap.order.indexOf('capture.stop')).toBeLessThan(w.tap.order.indexOf('capture.detach'));
    expect(w.tap.order.indexOf('capture.detach')).toBeLessThan(w.tap.order.lastIndexOf('frame:jarvis.live.share'));
    expect(r.share()).toEqual({ source: 'camera', label: 'Camera', state: 'stopped' });
    expect(r.choices()).toEqual(['camera', 'screen']);
    expect(await c.live.state()).toMatchObject({ mode: 'live' });
    expect(r.counts.ended).toBe(0);

    const screen = r.makeFeed('screen');
    await r.controller.startVideo(screen);
    expect(r.share()).toEqual({ source: 'screen', label: 'Shared screen', state: 'running' });
    expect(sent(w)).toEqual([['camera', 'started'], ['camera', 'stopped'], ['screen', 'started']]);
    expect(r.replaced).toEqual([camera.track, null, screen.track]);
    await until(() => results(w).length === 3, 'every result');
    expect(results(w).map(frame => (frame.result as Frame).status)).toEqual(['applied', 'applied', 'applied']);
    expect(w.tap.sent.filter(frame => frame.type === 'jarvis.live.offer')).toHaveLength(1);
    expect(r.errors).toEqual([]);
    expectNoAuthority(c.w, r.patches, r.errors, c.seen);

    // The video is no grant of the browser or of any control: nothing but the share frames was written for it.
    expect(w.tap.sent.filter(frame => String(frame.type).startsWith('jarvis.live.windows'))).toEqual([]);
    r.controller.stop();
    await quiet();
    expect(screen.track.readyState).toBe('ended');
    expect(r.counts.ended).toBe(1);
  }, TEST_MS);

  it('a Stop the host never confirms still ends the camera chosen mid-call on this PC before the host is told, the call stays, Dan is told it was not confirmed, and he can choose again', async () => {
    const c = await chain();
    const { w } = c;
    const r = renderer(c);
    await ready(r);
    const camera = r.makeFeed('camera');
    await r.controller.startVideo(camera);
    await until(() => results(w).length === 1, 'the start result');

    const dropped = w.tap.dropped;
    w.tap.dropNext('jarvis.live.control.result');
    const stopping = r.controller.stopVideo();
    await until(() => w.tap.dropped === dropped + 1, 'the confirmation to be lost');
    expect(camera.track.readyState).toBe('ended');
    expect(r.replaced).toEqual([camera.track, null]);
    expect(w.tap.order.indexOf('capture.stop')).toBeLessThan(w.tap.order.lastIndexOf('frame:jarvis.live.share'));
    expect(r.share()).toEqual({ source: 'camera', label: 'Camera', state: 'stopped' });
    w.clock.advance(5000);
    await stopping;
    expect(r.note()).toBe(liveMessages.videoStopUnconfirmed);
    expect(camera.stops).toBe(1);
    expect(r.counts.ended).toBe(0);
    expect(await c.live.state()).toMatchObject({ mode: 'live' });

    const screen = r.makeFeed('screen');
    await r.controller.startVideo(screen);
    expect(r.share()).toEqual({ source: 'screen', label: 'Shared screen', state: 'running' });
    expect(r.replaced).toEqual([camera.track, null, screen.track]);
    expect(w.tap.sent.filter(frame => frame.type === 'jarvis.live.offer')).toHaveLength(1);
    r.controller.stop();
    await quiet();
    expect(screen.track.readyState).toBe('ended');
  }, TEST_MS);

  it('the screen Dan selected before the press and a choice after a Stop of it share one offer: either source can be chosen after the Stop, since the host reserved both', async () => {
    const c = await chain();
    const r = renderer(c, { video: 'screen' });
    await ready(r);
    expect(r.share()).toEqual({ source: 'screen', label: 'Shared screen', state: 'running' });
    expect(r.choices()).toEqual(['camera', 'screen']);
    await r.controller.stopVideo();
    const camera = r.makeFeed('camera');
    await r.controller.startVideo(camera);
    expect(r.share()).toEqual({ source: 'camera', label: 'Camera', state: 'running' });
    expect(sent(c.w)).toEqual([['screen', 'stopped'], ['camera', 'started']]);
    expect(r.offers()).toHaveLength(1);
    r.controller.stop();
    await quiet();
  }, TEST_MS);

  it('a choice made twice at once starts one capture; a feed that ends, or a call that ends, while the host is being asked attaches nothing and stops the capture', async () => {
    const c = await chain();
    const { w } = c;
    const r = renderer(c);
    await ready(r);

    const first = r.makeFeed('camera');
    const second = r.makeFeed('screen');
    const starting = r.controller.startVideo(first);
    await r.controller.startVideo(second);
    await starting;
    expect(second.stops).toBe(0);
    expect(r.share()).toEqual({ source: 'camera', label: 'Camera', state: 'running' });
    expect(sent(w)).toEqual([['camera', 'started']]);
    expect(r.replaced).toEqual([first.track]);
    await r.controller.stopVideo();

    const gone = r.makeFeed('screen');
    const choosing = r.controller.startVideo(gone);
    r.controller.videoEnded(gone);
    await choosing;
    expect(gone.stops).toBeGreaterThan(0);
    expect(r.replaced).toEqual([first.track, null]);
    // The host applied the start before the feed ended, so it is told the capture it will never get.
    await until(() => sent(w).length === 4, 'the stop of the choice that ended');
    expect(sent(w)).toEqual([['camera', 'started'], ['camera', 'stopped'], ['screen', 'started'], ['screen', 'stopped']]);
    expect(r.share()).toEqual({ source: 'camera', label: 'Camera', state: 'stopped' });

    const last = r.makeFeed('camera');
    const pending = r.controller.startVideo(last);
    r.controller.stop();
    await pending;
    await quiet();
    expect(last.stops).toBeGreaterThan(0);
    expect(last.track.readyState).toBe('ended');
    expect(r.replaced).toEqual([first.track, null, null]);
    expect(r.errors).toEqual([]);
  }, TEST_MS);

  it('the host withdraws a reserved source: it is no longer offered, nothing is attached for it, and a running one stops at once and is acknowledged', async () => {
    const c = await chain();
    const { w } = c;
    const r = renderer(c);
    await ready(r);
    const grant = w.harness.binds.at(-1)!.grant;
    const revoke = (source: string) => w.tap.inject({ type: 'jarvis.live.share.revoke', source, reason: 'dan_stopped_sharing', jarvisSessionId: grant.jarvisSessionId, grantId: grant.grantId, epoch: 1 });

    revoke('camera');
    await until(() => r.choices()?.join() === 'screen', 'the camera to be withdrawn');
    await until(() => sent(w).length === 1, 'the acknowledgement');
    expect(sent(w)).toEqual([['camera', 'stopped']]);
    const refused = r.makeFeed('camera');
    await r.controller.startVideo(refused);
    expect(refused.stops).toBe(1);
    expect(r.note()).toBe(liveMessages.videoRevoked);
    expect(r.replaced).toEqual([]);
    expect(sent(w).filter(([, state]) => state === 'started')).toEqual([]);

    const screen = r.makeFeed('screen');
    await r.controller.startVideo(screen);
    expect(r.share()!.state).toBe('running');
    revoke('screen');
    await until(() => r.share()?.state === 'revoked', 'the screen to be revoked on the page');
    expect(screen.track.readyState).toBe('ended');
    expect(r.note()).toBe(liveMessages.videoRevoked);
    expect(r.choices()).toEqual([]);
    expect(await c.live.state()).toMatchObject({ mode: 'live' });
    expect(r.counts.ended).toBe(0);
    r.controller.stop();
    await quiet();
  }, TEST_MS);

  it('switching between camera and screen while provider work and a lookup are running leaves every line, the call and the audio alone, and a lookup sent after the switch is answered in the same call', async () => {
    const c = await chain();
    const { w } = c;
    const r = renderer(c);
    await ready(r);
    const sid = w.harness.sid();
    const lines = () => r.rows().map(row => [row.key, row.phase, row.stoppable]);
    const lookupLine = async (n: number) => `typed_${((await r.controller.sendText(id(n), `Question ${n}?`)) as { messageId: string }).messageId}`;

    w.harness.voiceAsk(sid, 'delegation-1', 'call-1');
    await until(() => w.harness.started.length === 1, 'the provider work turn');
    const first = await lookupLine(1);
    await until(() => r.rows().length === 2, 'the provider line and the lookup line');
    const both = [['provider:call-1:delegation-1', 'running', true], [`lookup:${first}`, 'running', true]];
    expect(lines()).toEqual(both);

    // The camera is chosen with both lines running: the share frame is the only thing written, and neither line moves.
    const mark = callMark(w, sid);
    const camera = r.makeFeed('camera');
    await r.controller.startVideo(camera);
    expect(r.share()).toEqual({ source: 'camera', label: 'Camera', state: 'running' });
    expect(lines()).toEqual(both);

    // The provider work ends while the camera is shared; the lookup behind it then runs, and the camera neither waits for it nor stops it.
    w.harness.held.get('call-1')!('Done.');
    await until(() => w.harness.started.length === 2 && works(w).some(event => event.phase === 'finished' && event.callId === 'call-1'), 'the lookup to run under the camera');
    expect(lines()).toEqual([[`lookup:${first}`, 'running', true]]);
    expect(r.share()).toEqual({ source: 'camera', label: 'Camera', state: 'running' });

    // Switching to the screen is Stop, then a new choice, in the same call, with the lookup still running.
    await r.controller.stopVideo();
    expect(camera.track.readyState).toBe('ended');
    expect(lines()).toEqual([[`lookup:${first}`, 'running', true]]);
    const screen = r.makeFeed('screen');
    await r.controller.startVideo(screen);
    expect(r.share()).toEqual({ source: 'screen', label: 'Shared screen', state: 'running' });
    expect(lines()).toEqual([[`lookup:${first}`, 'running', true]]);
    expect(sent(w)).toEqual([['camera', 'started'], ['camera', 'stopped'], ['screen', 'started']]);
    expect(r.replaced).toEqual([camera.track, null, screen.track]);

    // Dan goes on typing under the screen: the new lookup waits behind the first, and each answer takes only its own line off.
    const second = await lookupLine(2);
    await until(() => r.rows().length === 2, 'the second lookup line');
    expect(lines()).toEqual([[`lookup:${first}`, 'running', true], [`lookup:${second}`, 'running', true]]);
    w.harness.held.get(first)!('Your next meeting is at ten.');
    await until(() => w.harness.started.length === 3, 'the second lookup to run');
    await until(() => lines().length === 1, 'the first lookup to leave');
    expect(lines()).toEqual([[`lookup:${second}`, 'running', true]]);
    w.harness.held.get(second)!('Nothing else today.');
    await until(() => r.rows().length === 0, 'the second lookup to leave');
    expect(r.share()).toEqual({ source: 'screen', label: 'Shared screen', state: 'running' });

    expect(works(w).filter(event => event.phase === 'finished').map(event => event.callId)).toEqual(['call-1', first, second]);
    expect(w.tap.sent.filter(frame => frame.type === 'jarvis.live.stop')).toEqual([]);
    expect(w.harness.started[0]!.signal.aborted).toBe(false);
    expect({ foundryCloses: w.harness.closes(sid), peerCloses: w.peer.closes }).toEqual({ foundryCloses: mark.foundryCloses, peerCloses: mark.peerCloses });
    expect(w.realtime.start).not.toHaveBeenCalled();
    expect(w.realtime.stop).not.toHaveBeenCalled();
    expect(w.tap.sent.filter(frame => frame.type === 'jarvis.live.offer')).toHaveLength(1);
    expect(await c.live.state()).toMatchObject({ mode: 'live' });
    expect({ ended: r.counts.ended, errors: r.errors, unavailable: r.unavailable }).toEqual({ ended: 0, errors: [], unavailable: [] });
    expectNoAuthority(w, r.patches, r.errors, c.seen);
    r.controller.stop();
    await quiet();
    expect(screen.track.readyState).toBe('ended');
  }, TEST_MS);

  it('a host that does not advertise the reservation gets the plain audio offer with no new key, and Dan can choose nothing in the call', async () => {
    const c = await chain({ entry: { reserveVideo: undefined } });
    const r = renderer(c);
    await ready(r);
    expect(Object.keys(r.offers()[0]!)).toEqual(['type', 'sdp']);
    expect(r.offers()[0]!.sdp).not.toContain('m=video');
    expect(r.pcs[0].transceivers.map(({ track, kind }) => track?.kind ?? kind)).toEqual(['audio']);
    expect(r.choices()).toBeNull();
    const camera = r.makeFeed('camera');
    await r.controller.startVideo(camera);
    expect(camera.stops).toBe(0);
    expect(shares(c.w)).toEqual([]);
    expect(r.replaced).toEqual([]);
    expect(await c.live.state()).toMatchObject({ mode: 'live' });
    r.controller.stop();
    await quiet();
  }, TEST_MS);

  it('a reservation without a video section is never sent: the start is refused and the host sees no offer', async () => {
    const w = await world();
    w.state.sdp = () => ({ sdp: offerSdp(++w.state.versions), reserveVideo: true });
    w.trial.arm();
    expect(await w.trial.start()).toEqual({ status: 'refused', reason: 'offer_refused' });
    expect(w.tap.sent.filter(frame => frame.type === 'jarvis.live.offer')).toEqual([]);
    expect(await w.trial.stop()).toMatchObject({ status: 'idle' });
  }, TEST_MS);
});

// A video share is no grant of the browser. The tab and its grant travel on the first offer only for a host that advertised BOTH `windowsContext` and `windowsUnshare` (it can end the grant), whatever source the offer declares. The merged host (2b0cd93e3)
// advertises `shares` and `windowsContext` but no `windowsUnshare`: a `screen` or `camera` is declared and nothing names the tab, nothing is asked of the app, no grant is taken and Dan is told the tab is unavailable. SIMULATED: the Windows app, the panel and the peer, as in
// `originWorld`; the host is the real one. The video itself is the device's own capture (the renderer's feed), apart from the tab: stopping it is the controller's Stop above, and the host stops no work for it.
describe.skipIf(!hostVideo || !hostAdvertises || hostUnshare)('Windows Live client: a video share on a host that cannot take the tab back names no tab', () => {
  const screen = (w: World, share: 'screen' | 'camera') => { w.state.sdp = () => ({ sdp: offerSdp(++w.state.versions, ['audio', 'video', 'application']), share }); };

  it.each(['screen', 'camera'] as const)('a %s share on the real host: the offer carries the declaration only, nothing is asked of the app and no grant is taken, Dan is told the tab is unavailable, Stop still reaches the host and the call stays', async source => {
    const { w, press } = await originWorld();
    press.resolve = async () => originNamed(windowsClient, tabOne, press.grant());
    screen(w, source);
    const { sid } = await enterLive(w, { video: true, share: source, sharing: 'unavailable' });
    expect(w.tap.sent).toEqual([{ type: 'jarvis.live.offer', sdp: expect.stringContaining('m=video 9 '), share: source }]);
    expect(Object.keys(w.tap.sent[0]!)).toEqual(['type', 'sdp', 'share']);
    expect(press.asked).toBe(0);
    expect(w.peer.videos).toEqual([true]);
    expect(await spokenOrigin(w, sid, 1)).toBeUndefined();

    expect(await w.transport.share(source, 'stopped')).toMatchObject({ status: 'applied' });
    expect(await w.transport.unshare()).toEqual({ status: 'rejected', reason: 'unsupported', local: true });
    expect(w.tap.sent.map(frame => frame.type)).toEqual(['jarvis.live.offer', 'jarvis.live.share']);
    expect(w.transport.state()).toMatchObject({ phase: 'live', bound: true });
    await w.trial.stop();
    expect(press.revoked).toEqual([]);
    expect(JSON.stringify(w.events)).not.toMatch(new RegExp(`${tabGrant}|${windowsClient}`, 'u'));
  }, TEST_MS);
});

// Runs on every host: the entry is bent, so what the client refuses is proven where nothing can answer. A host that says it takes the page and the video but cannot take the tab back is never offered a grant, with or without a declared source.
describe('Windows Live client: a video share never carries a tab grant to a host that cannot take it back', () => {
  const video = ['audio', 'video', 'application'];
  it.each(['screen', 'camera'] as const)('a %s offer with a grant is refused before the wire when the entry says `windowsContext` and `shares` but no `windowsUnshare`', async source => {
    const w = await world({}, undefined, undefined, { windowsContext: true, windowsUnshare: undefined, shares: ['camera', 'screen'], reserveVideo: undefined });
    expect(await w.transport.start()).toEqual({ status: 'entry', windowsContext: true, windowsUnshare: false, shares: ['camera', 'screen'] });
    await expect(w.transport.offer(offerSdp(1, video), sharedOf(windowsClient), source)).rejects.toThrow(liveRefusals.noShare);
    expect(w.tap.sent).toEqual([]);
    expect(w.transport.state().bound).toBe(false);
    await w.transport.end();
  }, TEST_MS);
});

describe.skipIf(!hostStrict)('Windows Live client: a host that does not know the shared-tab keys', () => {
  it('ends the call for the extra field a client could send, which is why none is ever sent to a host that did not advertise it', async () => {
    const w = await world();
    w.trial.arm();
    const entry = await w.transport.start();
    expect(entry.status).toBe('entry');
    // SIMULATED: a client that sent the field anyway, written on the real socket as a buggy renderer would.
    w.tap.forge({ type: 'jarvis.live.offer', sdp: offerSdp(1), ...sharedOf(windowsClient) });
    await until(() => liveEnded(w).length === 1, 'the host to end the call');
    expect(nothingMade(w)).toEqual([0, 0, 0]);
    expect(w.transport.state().bound).toBe(false);
  }, TEST_MS);
});

describe.skipIf(!hostShares)('Windows Live client: the shared tab against a host that takes it and takes it back', () => {
  it('a press that shared nothing names only where Dan is: no grant is sent or held, and the host hands that origin to the spoken work', async () => {
    const { w, press, app } = await originWorld();
    press.shared = undefined;
    press.resolve = async () => originNamed(app.sessionId);
    const { sid, grant } = await enterLive(w);
    expect(w.tap.sent).toEqual([{ type: 'jarvis.live.offer', sdp: expect.any(String), ...desktopOf(app.sessionId) }]);
    expect(press.asked).toBe(1);
    const asked = await spokenOrigin(w, sid, 1);
    expect(asked).toEqual({ clientId: windowsClient, ownerId, surface: 'desktop', liveWork: { liveGrantId: grant.grantId, epoch: 1, callId: 'call-1' }, ...heldKey });
    expect(asked?.held?.()).toBe(holds(true));
    w.harness.held.get('call-1')!('Done.');
    await until(() => w.tap.received.filter(frame => frame.type === 'jarvis.live.work.finished').length === 1, 'the first ask to finish');

    // A reconnect alone, with no share involved, ends the access of what was asked before it; the next ask holds its own.
    expect(await w.transport.offer(offerSdp(2))).toMatchObject({ status: 'ready' });
    const current = w.harness.sid();
    await until(() => w.harness.service.attached(current), 'the sideband of the new epoch');
    expect(asked?.held?.()).toBe(holds(false));
    const again = await spokenOrigin(w, current, 2);
    expect(again?.held?.()).toBe(holds(true));
    await w.trial.stop();
    await until(() => again?.held?.() !== true, 'the ended call to hold nothing');
    expect(again?.held?.()).toBe(holds(false));
    expect(press.revoked).toEqual([]);
  }, TEST_MS);

  it('an unshared origin the host cannot verify never costs Dan the call: the host is offered once more without it, and the result says Live cannot move the app', async () => {
    const { w, press } = await originWorld();
    press.shared = undefined;
    press.resolve = async () => originNamed('2e6b0b64-8f1d-4c53-a7e9-4d0a6c1b9e32');
    await enterLive(w, { windows: 'unavailable' });
    expect(offersSent(w).map(frame => Object.keys(frame))).toEqual([['type', 'sdp', 'windowsOrigin'], ['type', 'sdp']]);
    expect(w.tap.received.filter(frame => frame.type === 'jarvis.live.refused')).toHaveLength(1);
    expect(nothingMade(w)).toEqual([1, 1, 1]);
    await w.trial.stop();
    expect(press.revoked).toEqual([]);
  }, TEST_MS);

  it('a shared tab sends its grant on the one offer, the call carries the tab and the grant, and the end releases it once: the host revokes it with the call and the next call sends the tab\'s fresh grant, never the old one', async () => {
    const { w, press, app, channel } = await originWorld();
    press.resolve = async () => originNamed(app.sessionId, tabOne, press.grant());
    const first = await enterLive(w, { sharing: 'taken' });
    expect(w.tap.sent).toEqual([{ type: 'jarvis.live.offer', sdp: expect.any(String), windowsOrigin: { sessionId: app.sessionId, surface: 'browser', tabId: tabOne }, windowsTabGrant: tabGrant }]);
    expect(channel.isRevoked(tabGrant)).toBe(false);
    const asked = await spokenOrigin(w, first.sid, 1);
    expect(asked).toEqual({ clientId: windowsClient, ownerId, surface: 'browser', tabId: tabOne, grant: tabGrant, liveWork: { liveGrantId: first.grant.grantId, epoch: 1, callId: 'call-1' }, ...heldKey });
    expect(asked?.held?.()).toBe(holds(true));
    expect(loggedAll(w, 'voice.live_entry.windows_context', '"why":"shared_tab"')).toBe(1);
    expect(w.harness.logs.join('\n')).not.toContain(tabGrant);
    expect(press.revoked).toEqual([]);

    await w.trial.stop();
    expect(press.revoked).toEqual([[tabOne, tabGrant]]);
    await until(() => channel.isRevoked(tabGrant), 'the host to revoke the share with the call');
    expect(asked?.held?.()).toBe(holds(false));

    const before = w.tap.sent.length;
    const second = await enterLive(w, { sharing: 'taken' });
    expect(w.tap.sent[before]).toMatchObject({ type: 'jarvis.live.offer', windowsOrigin: { sessionId: app.sessionId, surface: 'browser', tabId: tabOne }, windowsTabGrant: nextGrant });
    expect(JSON.stringify(w.tap.sent.slice(before))).not.toContain(tabGrant);
    const later = await spokenOrigin(w, second.sid, 2);
    expect(later).toMatchObject({ surface: 'browser', tabId: tabOne, grant: nextGrant });
    expect(later?.held?.()).toBe(holds(true));
    // The new call and its new grant give the ended call's ask nothing back.
    expect(asked?.held?.()).toBe(holds(false));
    await w.trial.stop();
    await until(() => later?.held?.() !== true, 'the ended call to hold nothing');
    expect(later?.held?.()).toBe(holds(false));
    expect(press.revoked).toEqual([[tabOne, tabGrant], [tabOne, nextGrant]]);
    expectNoAuthority(w);
    expect(JSON.stringify(w.events)).not.toMatch(new RegExp(`${tabGrant}|${nextGrant}|${app.sessionId}`, 'u'));
  }, TEST_MS);

  it('a call the host ends releases the share too, once: a lost socket, and the end of the call by Dan', async () => {
    const { w, press, app } = await originWorld();
    press.resolve = async () => originNamed(app.sessionId, tabOne, press.grant());
    const { sid } = await enterLive(w, { sharing: 'taken' });
    const asked = await spokenOrigin(w, sid, 1);
    expect(asked?.held?.()).toBe(holds(true));
    w.tap.loseSocket();
    await expectEnded(w, sid, 'disconnected', { retained: true });
    expect(asked?.held?.()).toBe(holds(false));
    expect(press.revoked).toEqual([[tabOne, tabGrant]]);
    // The call is over: a second End finds nothing to release.
    expect(await w.trial.stop()).toEqual({ status: 'idle' });
    expect(press.revoked).toEqual([[tabOne, tabGrant]]);
  }, TEST_MS);

  // Taking the tab back mid-call meets in the trial. DEVICE: the browser panel clears its own grant when Dan turns Share off or closes the tab and says so (the REAL panel does that in the chain tests below; here the panel is
  // `press.panelShares`); the trial stops its own access in that same turn. HOST: `jarvis.live.windows.unshare` is answered only after the app confirmed the grant revoked. A grant the host revokes on its own is simply gone from the next ask.
  it('a share the host revokes mid-call is gone from the next ask while the call keeps its tab and its name, and the call stays up', async () => {
    const { w, press, app, channel } = await originWorld();
    press.resolve = async () => originNamed(app.sessionId, tabOne, press.grant());
    const { sid, grant } = await enterLive(w, { sharing: 'taken' });
    const first = await spokenOrigin(w, sid, 1);
    expect(first?.grant).toBe(tabGrant);
    expect(first?.held?.()).toBe(holds(true));
    w.harness.held.get('call-1')!('Done.');
    await until(() => w.tap.received.filter(frame => frame.type === 'jarvis.live.work.finished').length === 1, 'the first ask to finish');

    channel.revokeGrant(tabGrant);
    expect(first?.held?.()).toBe(holds(false));
    const second = await spokenOrigin(w, sid, 2);
    expect(second).toEqual({ clientId: windowsClient, ownerId, surface: 'browser', tabId: tabOne, liveWork: { liveGrantId: grant.grantId, epoch: 1, callId: 'call-2' }, ...heldKey });
    // An ask made after the revocation is an ordinary unshared one; the one that carried the share stays without access.
    expect([second?.held?.(), first?.held?.()]).toEqual([holds(true), holds(false)]);
    expect(w.transport.state()).toMatchObject({ phase: 'live', bound: true });
    await w.trial.stop();
    expect(press.revoked).toEqual([[tabOne, tabGrant]]);
  }, TEST_MS);

  it('Dan stopping the share mid-call: the local access stops before the one frame is written, the host revokes the grant and says so once, the next spoken ask names the tab without the grant, a typed turn names nothing, and the call and its name go on', async () => {
    const { w, press, app, channel, stopSharing } = await originWorld();
    press.resolve = async () => originNamed(app.sessionId, tabOne, press.grant());
    const { sid, grant } = await enterLive(w, { sharing: 'taken' });
    const first = await spokenOrigin(w, sid, 1);
    expect(first?.grant).toBe(tabGrant);
    expect(first?.held?.()).toBe(holds(true));
    w.harness.held.get('call-1')!('Done.');
    await until(() => w.tap.received.filter(frame => frame.type === 'jarvis.live.work.finished').length === 1, 'the first ask to finish');
    const sent = w.tap.sent.length;

    const stopping = stopSharing();
    // In the same turn, before anything is awaited: the grant is released, then the frame is written, and it names no grant.
    expect(press.revoked).toEqual([[tabOne, tabGrant]]);
    expect(w.tap.order.slice(-2)).toEqual(['windows.revoke', 'frame:jarvis.live.windows.unshare']);
    expect(w.tap.sent).toHaveLength(sent + 1);
    const frame = w.tap.sent.at(-1)!;
    expect(frame).toEqual({ type: 'jarvis.live.windows.unshare', requestId: expect.stringMatching(/^live-\d+$/u) });
    expect(await stopping).toEqual({ status: 'ended' });
    expect(w.tap.received.filter(received => received.type === 'jarvis.live.windows.unshared')).toEqual([{ type: 'jarvis.live.windows.unshared', requestId: frame.requestId, status: 'ended' }]);
    expect(channel.isRevoked(tabGrant)).toBe(true);
    expect(first?.held?.()).toBe(holds(false));
    const second = await spokenOrigin(w, sid, 2);
    expect(second).toEqual({ clientId: windowsClient, ownerId, surface: 'browser', tabId: tabOne, liveWork: { liveGrantId: grant.grantId, epoch: 1, callId: 'call-2' }, ...heldKey });
    expect(second?.held?.()).toBe(holds(true));
    w.harness.held.get('call-2')!('Done.');
    await until(() => w.tap.received.filter(received => received.type === 'jarvis.live.work.finished').length === 2, 'the second ask to finish');
    expect(w.transport.state()).toMatchObject({ phase: 'live', bound: true });
    expect(w.ended).toEqual([]);

    // Nothing is left to end: no second frame, from the panel or from the transport, and Stop sharing again changes nothing.
    expect(await stopSharing()).toEqual({ status: 'none' });
    expect(await w.transport.unshare()).toEqual({ status: 'none', local: true });
    expect(w.tap.sent.filter(each => each.type === 'jarvis.live.windows.unshare')).toHaveLength(1);
    expect(press.revoked).toEqual([[tabOne, tabGrant]]);

    // A typed turn carries no origin and no grant, and nothing after the first offer ever names the grant.
    expect(await w.trial.sendText(id(1), 'Read me the first paragraph.')).toMatchObject({ status: 'accepted' });
    expect(JSON.stringify(w.tap.sent.slice(1))).not.toContain(tabGrant);
    expect(w.tap.sent.at(-1)).not.toHaveProperty('windowsOrigin');
    expect(loggedAll(w, 'voice.live_entry.windows_context', '"outcome":"unshared"')).toBe(1);
    expect(w.harness.logs.join('\n')).not.toContain(tabGrant);
    expectNoAuthority(w);
    expect(JSON.stringify(w.events)).not.toContain(tabGrant);

    // The end of the call finds nothing held: the grant is not released a second time.
    await w.trial.stop();
    expect(press.revoked).toEqual([[tabOne, tabGrant]]);
  }, TEST_MS);

  it('an unshare sent while the offer is still opening the call ends the share the offer carried before the call is ready, and the next ask names no grant', async () => {
    const { w, app, channel } = await originWorld();
    expect(await w.transport.start()).toMatchObject({ status: 'entry', windowsContext: true, windowsUnshare: true });
    const offering = w.transport.offer(offerSdp(1), sharedOf(app.sessionId));
    const unsharing = w.transport.unshare();
    expect(w.tap.sent.map(frame => String(frame.type))).toEqual(['jarvis.live.offer', 'jarvis.live.windows.unshare']);
    expect(await unsharing).toEqual({ status: 'ended' });
    expect(await offering).toMatchObject({ status: 'ready' });
    expect(channel.isRevoked(tabGrant)).toBe(true);
    const sid = w.harness.sid();
    await until(() => w.harness.service.attached(sid), 'the sideband');
    const asked = await spokenOrigin(w, sid, 1);
    expect(asked).toMatchObject({ surface: 'browser', tabId: tabOne });
    expect(asked).not.toHaveProperty('grant');
    expect(w.transport.state()).toMatchObject({ phase: 'live', bound: true });
    await w.transport.end();
  }, TEST_MS);

  it.each([
    ['before any offer', async () => undefined],
    ['on a call that carries the desktop and no tab', async (w: World, app: { sessionId: string }) => { expect(await w.transport.offer(offerSdp(1), desktopOf(app.sessionId))).toMatchObject({ status: 'ready' }); }],
  ])('an unshare %s has nothing to end: the host says none, the entry stays open, and the call can still be offered on without a tab', async (_name, prepare) => {
    const { w, app, channel } = await originWorld();
    expect(await w.transport.start()).toMatchObject({ status: 'entry', windowsUnshare: true });
    await prepare(w, app);
    expect(await w.transport.unshare()).toEqual({ status: 'none' });
    expect(channel.isRevoked(tabGrant)).toBe(false);
    expect(w.ended).toEqual([]);
    expect(await w.transport.offer(offerSdp(2), desktopOf(app.sessionId))).toMatchObject({ status: 'ready' });
    await w.transport.end();
  }, TEST_MS);

  it('a host that cannot confirm the revocation closes the call (1011): it ends visibly as unshare_failed, the local grant was released first, and nothing is resent, reconnected or retried without the share', async () => {
    const released: unknown[] = [];
    let shared = true;
    // The host's own failing port: it never confirms the grant revoked.
    const port = { resolve: () => ({ clientId: windowsClient, ownerId, surface: 'browser', tabId: tabOne, grant: tabGrant }), isRevoked: () => false, revoke: () => undefined };
    const w: World = await world({ boundOrigin: true, windowsOrigin: port as never }, undefined, {
      shared: () => sharedTab(),
      resolve: async () => originNamed(windowsClient, tabOne, tabGrant),
      revoke: (tabId, grant) => { released.push([tabId, grant]); w.tap.order.push('windows.revoke'); },
      holds: () => shared,
    });
    const { sid } = await enterLive(w, { sharing: 'taken' });
    shared = false;
    const stopping = w.trial.shareChanged();
    expect(released).toEqual([[tabOne, tabGrant]]);
    expect(w.tap.order.slice(-2)).toEqual(['windows.revoke', 'frame:jarvis.live.windows.unshare']);
    expect(await stopping).toEqual({ status: 'failed', reason: 'unshare_failed' });
    await expectEnded(w, sid, 'unshare_failed');
    expect(w.tap.received.some(frame => frame.type === 'jarvis.live.windows.unshared')).toBe(false);
    expect(w.tap.sent.map(frame => String(frame.type))).toEqual(['jarvis.live.offer', 'jarvis.live.windows.unshare']);
    expect(loggedAll(w, 'voice.live_entry.windows_context', '"outcome":"unconfirmed"')).toBe(1);
    expect(w.transport.state().bound).toBe(false);
    expect(released).toEqual([[tabOne, tabGrant]]);
    expectNoAuthority(w);
  }, TEST_MS);

  it('a host that never answers the unshare ends the call visibly as unshare_failed after the wait, with End sent once and no second unshare', async () => {
    const { w, press, app, channel, stopSharing } = await originWorld();
    press.resolve = async () => originNamed(app.sessionId, tabOne, press.grant());
    const { sid } = await enterLive(w, { sharing: 'taken' });
    const dropped = w.tap.dropped;
    w.tap.dropNext('jarvis.live.windows.unshared');
    const stopping = stopSharing();
    await until(() => w.tap.dropped === dropped + 1, 'the answer to be lost');
    expect(w.ended).toEqual([]);
    w.clock.advance(60_000);
    expect(await stopping).toEqual({ status: 'failed', reason: 'unshare_failed' });
    await expectEnded(w, sid, 'unshare_failed');
    expect(w.tap.sent.map(frame => String(frame.type))).toEqual(['jarvis.live.offer', 'jarvis.live.windows.unshare', 'jarvis.live.end']);
    // The local access had stopped at the press of Stop sharing, and the host revoked the grant with the call it ended.
    expect(press.revoked).toEqual([[tabOne, tabGrant]]);
    await until(() => channel.isRevoked(tabGrant), 'the host to revoke the grant with the call');
  }, TEST_MS);

  it('after an unshare a reconnect of the call may say nothing and nothing else: an offer that names the ended grant, the tab without its grant or any origin is refused before the wire, because the host compares the whole context', async () => {
    const { w, press, app, stopSharing } = await originWorld();
    press.resolve = async () => originNamed(app.sessionId, tabOne, press.grant());
    await enterLive(w, { sharing: 'taken' });
    expect(await stopSharing()).toEqual({ status: 'ended' });
    const sent = w.tap.sent.length;
    const browserOnly = { windowsOrigin: { sessionId: app.sessionId, surface: 'browser', tabId: tabOne } };
    for (const context of [sharedOf(app.sessionId), sharedOf(app.sessionId, tabOne, nextGrant), browserOnly, desktopOf(app.sessionId), sharedOf(stranger)]) {
      await expect(w.transport.offer(offerSdp(2), context)).rejects.toThrow(liveRefusals.shareEnded);
    }
    expect(w.tap.sent).toHaveLength(sent);
    expect(w.transport.state()).toMatchObject({ phase: 'live', bound: true });

    expect(await w.transport.offer(offerSdp(2))).toMatchObject({ status: 'ready' });
    expect(w.tap.sent.at(-1)).toEqual({ type: 'jarvis.live.offer', sdp: expect.any(String) });
    expect(w.harness.binds).toHaveLength(1);
    const current = w.harness.sid();
    await until(() => w.harness.service.attached(current), 'the sideband of the new epoch');
    const asked = await spokenOrigin(w, current, 1);
    expect(asked).toMatchObject({ surface: 'browser', tabId: tabOne, liveWork: { epoch: 2 } });
    expect(asked).not.toHaveProperty('grant');
    expect(asked?.held?.()).toBe(holds(true));
    expect(w.tap.sent.filter(frame => frame.type === 'jarvis.live.windows.unshare')).toHaveLength(1);
    await w.trial.stop();
    expect(press.revoked).toEqual([[tabOne, tabGrant]]);
  }, TEST_MS);

  it('an unshare before a call exists asks nothing and sends nothing, and a double press of Stop sharing writes one frame', async () => {
    const idle = await originWorld();
    expect(await idle.w.transport.unshare()).toEqual({ status: 'closed' });
    expect(await idle.stopSharing()).toEqual({ status: 'none' });
    expect(idle.w.tap.sent).toEqual([]);
    expect(idle.w.tap.connects).toEqual([]);

    const { w, press, app, stopSharing } = await originWorld();
    press.resolve = async () => originNamed(app.sessionId, tabOne, press.grant());
    await enterLive(w, { sharing: 'taken' });
    const first = stopSharing();
    const second = w.transport.unshare();
    expect(await Promise.all([first, second])).toEqual([{ status: 'ended' }, { status: 'ended' }]);
    expect(w.tap.sent.filter(frame => frame.type === 'jarvis.live.windows.unshare')).toHaveLength(1);
    await w.trial.stop();
  }, TEST_MS);

  it.each([
    ['an app session the broker does not hold', tabOne, (o: Awaited<ReturnType<typeof originWorld>>) => originNamed(stranger, tabOne, o.press.grant())],
    ['a tab the app\'s snapshot does not list', tabTwo, (o: Awaited<ReturnType<typeof originWorld>>) => originNamed(o.app.sessionId, tabTwo, o.press.grant())],
    ['a tab the app has minimised', tabOne, (o: Awaited<ReturnType<typeof originWorld>>) => {
      o.show([{ viewId: tabOne, title: 'Tab one', state: 'minimised' }]);
      return originNamed(o.app.sessionId, tabOne, o.press.grant());
    }],
    ['an app that has reported no snapshot yet', tabOne, (o: Awaited<ReturnType<typeof originWorld>>) => originNamed(o.connect(ownerId, bareClient).sessionId, tabOne, o.press.grant())],
    ['another owner\'s app, which lists the very tab', tabOne, (o: Awaited<ReturnType<typeof originWorld>>) => {
      const theirs = o.connect(stranger, windowsClient);
      o.workspace.updateSnapshot(stranger, theirs.sessionId, { device: { kind: 'desktop' }, windows: [{ viewId: tabOne, title: 'Tab one' }], contextPanelOpen: false } as never, windowsClient);
      return originNamed(theirs.sessionId, tabOne, o.press.grant());
    }],
  ])('%s: Live is refused honestly, nothing is created, the call is not retried without the context, the share is released once, and a corrected press then enters', async (_name, shared, pick) => {
    const o = await originWorld();
    const { w, press, app, show } = o;
    press.shared = sharedTab(shared);
    const context = pick(o) as Frame;
    press.resolve = async () => context;
    w.trial.arm();
    expect(await w.trial.start()).toEqual({ status: 'refused', reason: 'windows_context_unavailable' });
    expect(w.tap.sent.map(frame => String(frame.type))).toEqual(['jarvis.live.offer', 'jarvis.live.end']);
    expect(w.tap.received.filter(frame => frame.type === 'jarvis.live.refused')).toEqual([{ type: 'jarvis.live.refused', status: 'denied', reason: 'windows_context_unavailable' }]);
    expect(nothingMade(w)).toEqual([0, 0, 0]);
    expect(w.peer.closes).toBe(1);
    expect(w.trial.mode()).toBe('idle');
    expect(w.realtime.start).not.toHaveBeenCalled();
    expect(press.revoked).toEqual(context.grant ? [[(context.origin as Frame).tabId, context.grant]] : []);
    expect(loggedAll(w, 'voice.live_entry.offer', '"reason":"windows_context_unavailable"')).toBe(1);

    // Dan presses Live again: a new press, a new context (the tab's next grant), a new call.
    show([{ viewId: tabOne, title: 'Tab one' }]);
    press.shared = sharedTab();
    press.resolve = async () => originNamed(app.sessionId, tabOne, press.grant());
    await enterLive(w, { sharing: 'taken' });
    expect(nothingMade(w)).toEqual([1, 1, 1]);
    expect(offersSent(w)).toHaveLength(2);
    expect(offersSent(w)[1]).toMatchObject({ windowsTabGrant: nextGrant });
    await w.trial.stop();
  }, TEST_MS);

  it('a reconnect of the call may repeat its context or say nothing and keeps the origin it was bound with, and one that names another or adds one is refused before the wire', async () => {
    const { w, press, app } = await originWorld();
    press.resolve = async () => originNamed(app.sessionId, tabOne, press.grant());
    const { grant } = await enterLive(w, { sharing: 'taken' });
    const sent = w.tap.sent.length;
    for (const other of [sharedOf(app.sessionId, tabTwo), sharedOf(app.sessionId, tabOne, nextGrant), desktopOf(app.sessionId), sharedOf(stranger)]) {
      await expect(w.transport.offer(offerSdp(2), other)).rejects.toThrow(liveRefusals.invalidOffer);
    }
    expect(w.tap.sent).toHaveLength(sent);
    expect(w.transport.state()).toMatchObject({ phase: 'live', bound: true });

    expect(await w.transport.offer(offerSdp(2), sharedOf(app.sessionId))).toMatchObject({ status: 'ready' });
    expect(await w.transport.offer(offerSdp(3))).toMatchObject({ status: 'ready' });
    expect(w.harness.binds).toHaveLength(1);
    expect(w.tap.received.filter(frame => frame.type === 'jarvis.live.ready').map(frame => frame.epoch)).toEqual([1, 2, 3]);
    const current = w.harness.sid();
    await until(() => w.harness.service.attached(current), 'the sideband of the last epoch');
    expect(await spokenOrigin(w, current, 1)).toMatchObject({ surface: 'browser', tabId: tabOne, grant: tabGrant, liveWork: { liveGrantId: grant.grantId, epoch: 3 } });
    await w.trial.stop();
    expect(press.revoked).toEqual([[tabOne, tabGrant]]);
  }, TEST_MS);
});

// A call about one Home message (backend a3931ce29, on main as 87c538ea4). `fakeHome` is Home as the host reads it: one card at one revision, and every ref the host asked about. SIMULATED: the host's own first-ask check
// (`stale` and `unavailable` withheld before PI) is not exported by the harness cut and is covered by the host's own unmodified test in the same run, so the frames it sends are INJECTED here, exactly as the host writes them.
const homeCard = { id: 'briefing-1', revision: 'rev-1' };
function fakeHome() {
  const home = { revision: homeCard.revision, mode: 'ok' as 'ok' | 'unavailable' | 'throws', reads: [] as Array<{ id: string; revision: string }> };
  const port = {
    resolve: async (ref: { id: string; revision: string }) => {
      home.reads.push({ id: ref.id, revision: ref.revision });
      if (home.mode === 'throws') throw new Error('home failed');
      if (home.mode === 'unavailable') return 'unavailable';
      return ref.id === homeCard.id && ref.revision === home.revision ? { headline: 'Dentist', body: 'The dentist moved to ten.' } : 'stale';
    },
  };
  return Object.assign(home, { port });
}
type FakeHome = ReturnType<typeof fakeHome>;
/** The host's words on the first ask of a call about a Home message, as the host writes them. */
const noticeOf = (status: string): Frame => ({ type: briefingNoticeType, status });
const briefingEvents = (w: World) => w.events.filter(event => event.type === 'live.briefing');
const frameTypes = (w: World) => w.tap.sent.map(frame => String(frame.type));
/** Nothing of the card's own words reaches a window, and the host's log keeps its ids out too. */
function expectCardStaysHome(w: World, ...values: unknown[]) {
  const text = JSON.stringify([w.events, ...values]);
  expect(text).not.toMatch(/Dentist|dentist moved/u);
  expect(w.harness.logs.join('\n')).not.toContain(homeCard.id);
}
const staleOnce = [
  ['stale_briefing', 'a card Home replaced or dismissed', (home: FakeHome) => { home.revision = 'rev-2'; }],
  ['briefing_unavailable', 'a Home that cannot answer', (home: FakeHome) => { home.mode = 'unavailable'; }],
  ['briefing_unavailable', 'a Home that throws', (home: FakeHome) => { home.mode = 'throws'; }],
] as const;

describe('Windows Live client: a Home message is never sent to a host that did not say it reads Home', () => {
  const homeWorld = (home: FakeHome) => (hostBriefing ? { homeBriefing: home.port as never } : {});

  it('the press is refused before any offer: no peer is asked, nothing is sent but End, Home is not read, nothing starts in its place, and the transport refuses the key itself', async () => {
    const home = fakeHome();
    const w = await world(homeWorld(home), undefined, undefined, { homeBriefingVersion: undefined });
    w.trial.arm();
    expect(await w.trial.start(homeCard)).toEqual({ status: 'refused', reason: 'briefing_capability' });
    expect(w.tap.received[0]).not.toHaveProperty('homeBriefingVersion');
    expect(frameTypes(w)).toEqual(['jarvis.live.end']);
    expect(w.peer.asked).toEqual([]);
    expect(nothingMade(w)).toEqual([0, 0, 0]);
    expect(home.reads).toEqual([]);
    expect(w.trial.mode()).toBe('idle');
    expect(w.realtime.start).not.toHaveBeenCalled();
    expect(w.events.some(event => String(event.type).startsWith('live.ready'))).toBe(false);

    expect(await w.transport.start()).toMatchObject({ status: 'entry' });
    const before = w.tap.sent.length;
    await expect(w.transport.offer(offerSdp(1), undefined, undefined, undefined, homeCard)).rejects.toThrow(liveRefusals.noBriefing);
    expect(w.tap.sent).toHaveLength(before);
    expect(w.transport.state()).toMatchObject({ phase: 'entry' });
    await w.transport.end();
  }, TEST_MS);

  it('the page says so in Realtime\'s own words and ends the press: nothing is offered, the microphone is released, and the next press without the message is its own call', async () => {
    const home = fakeHome();
    const c = await chain({ world: homeWorld(home), entry: { homeBriefingVersion: undefined } });
    const r = renderer(c);
    expect(await r.controller.start(homeCard)).toBe('failed');
    expect(r.errors).toEqual([briefingCallRefusals.capability]);
    expect(r.stopped()).toBe(true);
    expect(r.pcs).toEqual([]);
    expect(r.offers()).toEqual([]);
    expect(r.controller.active()).toBe(false);
    expect(c.sockets).toEqual([]);
    expect(c.outbound).toEqual([]);
    expect(home.reads).toEqual([]);

    const plain = renderer(c);
    expect(await plain.controller.start()).toBe('live');
    expect(plain.errors).toEqual([]);
    expect(Object.keys(plain.offers().at(-1)!)).not.toContain('homeBriefingRef');
    await c.live.stop();
  }, TEST_MS);
});

describe.skipIf(!hostBriefing)('Windows Live client: a call about a Home message, against the real host that reads Home', () => {
  it('a host that says it reads Home gets the exact message on the first offer only: the entry is advertised, Home is read once for that id and revision, the host binds it, and nothing of the card reaches a window', async () => {
    const home = fakeHome();
    const w = await world({ homeBriefing: home.port as never });
    expect(await w.transport.start()).toEqual({ status: 'entry', windowsContext: hostAdvertises, windowsUnshare: hostUnshare, shares: hostShareKinds, ...reserveKey, homeBriefingVersion: 1 });
    expect(w.tap.received[0]).toMatchObject({ type: 'jarvis.live.entry', homeBriefingVersion: 1 });
    expect(await w.transport.offer(offerSdp(1), undefined, undefined, undefined, homeCard)).toMatchObject({ status: 'ready' });
    expect(Object.keys(offersSent(w)[0]!)).toEqual(['type', 'sdp', 'homeBriefingRef']);
    expect(offersSent(w)[0]!.homeBriefingRef).toEqual(homeCard);
    expect(home.reads).toEqual([homeCard]);
    expect(w.harness.binds).toHaveLength(1);
    expect(w.harness.binds[0]!.homeBriefing).toMatchObject({ ref: homeCard, port: home.port });
    expect(w.transport.state()).toMatchObject({ phase: 'live', bound: true });

    // Bound, the call never adds or repeats a message: the offer is refused before the wire (the host would end the entry), and a reconnect says nothing.
    const sent = w.tap.sent.length;
    await expect(w.transport.offer(offerSdp(2), undefined, undefined, undefined, homeCard)).rejects.toThrow(liveRefusals.invalidOffer);
    await expect(w.transport.offer(offerSdp(2), undefined, undefined, undefined, { id: 'briefing-2', revision: 'rev-1' })).rejects.toThrow(liveRefusals.invalidOffer);
    expect(w.tap.sent).toHaveLength(sent);
    expect(await w.transport.offer(offerSdp(2))).toMatchObject({ status: 'ready' });
    expect(Object.keys(w.tap.sent.at(-1)!)).toEqual(['type', 'sdp']);
    expect(w.harness.binds).toHaveLength(1);
    expect(home.reads).toEqual([homeCard]);
    expectNoAuthority(w);
    expectCardStaysHome(w);
    await w.transport.end();
  }, TEST_MS);

  it('a call about no message sends the offer exactly as before and never reads Home, even on a host that can', async () => {
    const home = fakeHome();
    const w = await world({ homeBriefing: home.port as never });
    await enterLive(w);
    expect(w.tap.sent).toEqual([{ type: 'jarvis.live.offer', sdp: expect.stringContaining('v=0') }]);
    expect(Object.keys(w.tap.sent[0]!)).toEqual(['type', 'sdp']);
    expect(home.reads).toEqual([]);
    expect(w.harness.binds[0]!.homeBriefing).toBeUndefined();
    // The host sends no word about a message it was never given, and a stray one is not about this call.
    w.tap.inject(noticeOf('stale'));
    await quiet();
    expect(briefingEvents(w)).toEqual([]);
    expect(await w.trial.sendText(id(1), 'What is next today?')).toEqual({ status: 'accepted', messageId: '1' });
    await w.trial.stop();
  }, TEST_MS);

  it.each(staleOnce)('%s: %s ends the press with nothing started: one offer then End, nothing created or bound, no second offer and no plain call in its place, and a plain press then enters', async (reason, _name, change) => {
    const home = fakeHome();
    const w = await world({ homeBriefing: home.port as never });
    change(home);
    w.trial.arm();
    expect(await w.trial.start(homeCard)).toEqual({ status: 'refused', reason });
    expect(frameTypes(w)).toEqual(['jarvis.live.offer', 'jarvis.live.end']);
    expect(offersSent(w)[0]!.homeBriefingRef).toEqual(homeCard);
    expect(w.tap.received.filter(frame => frame.type === 'jarvis.live.refused')).toEqual([{ type: 'jarvis.live.refused', status: 'denied', reason }]);
    expect(nothingMade(w)).toEqual([0, 0, 0]);
    // The exact message was the only thing asked about: a newer card never stands in for it.
    expect(home.reads).toEqual([homeCard]);
    expect(w.peer.closes).toBe(1);
    expect(w.trial.mode()).toBe('idle');
    expect(w.realtime.start).not.toHaveBeenCalled();
    expect(loggedAll(w, 'voice.live_entry.offer', `"reason":"${reason}"`)).toBe(1);
    expectCardStaysHome(w);

    // Dan presses Voice again without the message: a new call, offered with nothing of Home.
    home.mode = 'ok';
    await enterLive(w);
    expect(nothingMade(w)).toEqual([1, 1, 1]);
    expect(Object.keys(offersSent(w)[1]!)).toEqual(['type', 'sdp']);
    expect(home.reads).toEqual([homeCard]);
    expect(w.harness.binds[0]!.homeBriefing).toBeUndefined();
    await w.trial.stop();
  }, TEST_MS);

  it('the host\'s first-ask words reach the page once each and keep the call open: bound is never shown, a repeat is dropped, an unnamed call or an unbound one hears nothing, and a typed Send still goes', async () => {
    const home = fakeHome();
    const w = await world({ homeBriefing: home.port as never });

    // Before the call is bound the frame is not about it.
    expect(await w.transport.start()).toMatchObject({ status: 'entry' });
    w.tap.inject(noticeOf('stale'));
    await quiet();
    expect(briefingEvents(w)).toEqual([]);
    await w.transport.end();

    await enterLive(w, {}, homeCard);
    w.tap.inject(noticeOf('bound'));
    w.tap.inject({ ...noticeOf('bound'), extra: 1 });
    w.tap.inject({ type: briefingNoticeType, status: 'maybe' });
    w.tap.inject({ type: briefingNoticeType });
    await quiet();
    expect(briefingEvents(w)).toEqual([]);

    w.tap.inject(noticeOf('stale'));
    w.tap.inject(noticeOf('stale'));
    w.tap.inject(noticeOf('unavailable'));
    w.tap.inject(noticeOf('unavailable'));
    await quiet();
    expect(briefingEvents(w)).toEqual([{ type: 'live.briefing', status: 'stale' }, { type: 'live.briefing', status: 'unavailable' }]);
    expect(w.trial.mode()).toBe('live');
    expect(w.transport.state()).toMatchObject({ phase: 'live', bound: true });
    expect(await w.trial.sendText(id(1), 'Is that still at ten?')).toEqual({ status: 'accepted', messageId: '1' });
    expectNoAuthority(w);
    expectCardStaysHome(w);
    expect(w.realtime.start).not.toHaveBeenCalled();
    await w.trial.stop();
  }, TEST_MS);

  it('through the page, preload and main: the press names the message once, a malformed one is refused in main before anything starts, and the first-ask notices land in the error slot once each on the call that stays open', async () => {
    const home = fakeHome();
    const c = await chain({ world: { homeBriefing: home.port as never } });
    for (const bad of [{ id: '', revision: 'rev-1' }, { id: 'briefing-1' }, { id: 'briefing-1', revision: 'rev-1', extra: true }, 'briefing-1', null]) {
      await expect(c.live.start(bad)).rejects.toThrow(trialRefusals.control);
    }
    expect(c.w.tap.connects).toEqual([]);
    expect(c.outbound).toEqual([]);
    expect(await c.live.state()).toMatchObject({ mode: 'idle' });

    const r = renderer(c);
    expect(await r.controller.start(homeCard)).toBe('live');
    expect(r.errors).toEqual([]);
    expect(r.offers()).toHaveLength(1);
    const first = r.offers()[0]!;
    expect(Object.keys(first).at(-1)).toBe('homeBriefingRef');
    expect(first.homeBriefingRef).toEqual(homeCard);
    expect(home.reads).toEqual([homeCard]);
    expect(c.w.harness.binds[0]!.homeBriefing).toMatchObject({ ref: homeCard });

    c.w.tap.inject(noticeOf('bound'));
    c.w.tap.inject(noticeOf('stale'));
    await until(() => r.errors.length === 1, 'the stale notice on the page');
    c.w.tap.inject(noticeOf('stale'));
    c.w.tap.inject(noticeOf('unavailable'));
    await until(() => r.errors.length === 2, 'the unavailable notice on the page');
    await quiet();
    expect(r.errors).toEqual([liveMessages.briefingStale, liveMessages.briefingUnavailable]);
    expect(r.controller.active()).toBe(true);
    expect(await c.live.state()).toMatchObject({ mode: 'live' });
    expect(c.sockets).toEqual([]);
    expect(c.outbound).toEqual([]);
    expectCardStaysHome(c.w, r.errors);
    await c.live.stop();
  }, TEST_MS);

  it.each([
    ['stale_briefing', briefingCallRefusals.stale, (home: FakeHome) => { home.revision = 'rev-2'; }],
    ['briefing_unavailable', briefingCallRefusals.unavailable, (home: FakeHome) => { home.mode = 'unavailable'; }],
  ])('%s through the page: the press fails in Realtime\'s own words with the microphone released and nothing offered again, and the next press without the message is its own call', async (_reason, words, change) => {
    const home = fakeHome();
    const c = await chain({ world: { homeBriefing: home.port as never } });
    change(home);
    const r = renderer(c);
    expect(await r.controller.start(homeCard)).toBe('failed');
    expect(r.errors).toEqual([words]);
    expect(r.stopped()).toBe(true);
    expect(r.pcs[0].closed).toBe(1);
    expect(r.offers()).toHaveLength(1);
    expect(frameTypes(c.w)).toEqual(['jarvis.live.offer', 'jarvis.live.end']);
    expect(r.controller.active()).toBe(false);
    expect(home.reads).toEqual([homeCard]);
    expect(c.sockets).toEqual([]);
    expect(c.outbound).toEqual([]);

    home.mode = 'ok';
    const plain = renderer(c);
    expect(await plain.controller.start()).toBe('live');
    expect(plain.errors).toEqual([]);
    expect(Object.keys(plain.offers().at(-1)!)).not.toContain('homeBriefingRef');
    expect(home.reads).toEqual([homeCard]);
    await c.live.stop();
  }, TEST_MS);
});

describe('Windows Live trial: the Windows context through main', () => {
  const sharedCapture = () => ({ lease: 'lease-1', surface: 'browser', tabId: tabOne, share: { sharedWindowTitle: 'Tab one', windowsTab: { id: tabOne, grant: tabGrant } } });

  it('a press that shared nothing resolves nothing and sends the one offer exactly as before: only type and sdp', async () => {
    const c = await chain();
    await enterChained(c, 1);
    expect(c.w.tap.sent).toEqual([{ type: 'jarvis.live.offer', sdp: expect.stringContaining('v=0') }]);
    expect(Object.keys(c.w.tap.sent[0]!)).toEqual(['type', 'sdp']);
    expect(feedStub.pruned).toBe(0);
    expectNoAuthority(c.w, c.seen);
  }, TEST_MS);

  it('a shared tab on a host that does not advertise the context is an ordinary call: the feed is never asked, the offer is only type and sdp, and the page is told Live cannot use the tab', async () => {
    const asked: unknown[] = [];
    const released: unknown[] = [];
    const c = await chain({ legacy: true, revokeShare: (tabId, grant) => { released.push([tabId, grant]); } });
    feedStub.capture = sharedCapture();
    feedStub.resolve = (captured: unknown) => { asked.push(captured); return undefined; };
    feedStub.grant = () => tabGrant;
    await c.win.prepareMicrophone();
    expect(await c.live.start()).toEqual({ status: 'started', mode: 'live', video: false, sharing: 'unavailable' });
    expect(asked).toEqual([]);
    expect(c.w.tap.sent).toEqual([{ type: 'jarvis.live.offer', sdp: expect.stringContaining('v=0') }]);
    expect(Object.keys(c.w.tap.sent[0]!)).toEqual(['type', 'sdp']);
    await until(() => c.w.harness.service.attached(c.w.harness.sid()), 'the sideband');
    expectNoAuthority(c.w, c.seen);
    expect(JSON.stringify(c.seen)).not.toContain(tabGrant);
    await c.live.stop();
    expect(released).toEqual([]);
    expect(feedStub.pruned).toBe(0);
  }, TEST_MS);

  it.skipIf(!hostShares)('a shared tab on a host that takes it and takes it back: main asks the feed once, for the capture of the press and never for the focus a later look shows, sends its answer on the one offer and releases the tab\'s grant when Dan ends the call', async () => {
    const asked: unknown[] = [];
    const released: unknown[] = [];
    let app = '';
    const c = await chain({ world: { boundOrigin: true }, revokeShare: (tabId, grant) => { released.push([tabId, grant]); }, sharedTab: (tabId, grant) => (grant === tabGrant ? { windowsTab: { id: tabId, grant } } : undefined) });
    const press = sharedCapture();
    feedStub.capture = press;
    feedStub.resolve = (captured: unknown) => { asked.push(captured); return { sessionId: app, surface: 'browser', tabId: tabOne }; };
    feedStub.grant = () => tabGrant;
    const workspace = c.w.harness.app.workspaceCommands;
    const connection = workspace.connect(ownerId, () => true, false, windowsClient);
    cleanups.push(() => { connection.close(); });
    app = connection.sessionId;
    expect(workspace.updateSnapshot(ownerId, app, { device: { kind: 'desktop' }, windows: [{ viewId: tabOne, title: 'Tab one' }], contextPanelOpen: false } as never, windowsClient)).toBe(true);

    await c.win.prepareMicrophone();
    // Dan moves on after the press: the capture is the one the press made.
    feedStub.capture = { lease: 'lease-2', surface: 'desktop' };
    expect(await c.live.start()).toEqual({ status: 'started', mode: 'live', video: false, sharing: 'taken' });
    expect(asked).toEqual([press]);
    expect(c.w.tap.sent).toEqual([{ type: 'jarvis.live.offer', sdp: expect.stringContaining('v=0'), windowsOrigin: { sessionId: app, surface: 'browser', tabId: tabOne }, windowsTabGrant: tabGrant }]);
    await until(() => c.w.harness.service.attached(c.w.harness.sid()), 'the sideband');
    // The page is told what happened, never which app session or which grant.
    expectNoAuthority(c.w, c.seen);
    expect(JSON.stringify(c.seen)).not.toMatch(new RegExp(`${tabGrant}|${app}`, 'u'));
    expect(released).toEqual([]);

    await c.live.stop();
    expect(released).toEqual([[tabOne, tabGrant]]);
    expect(feedStub.pruned).toBe(1);
  }, TEST_MS);

  it.skipIf(!hostShares)('a shared tab and a feed that cannot name the press: Live is refused honestly, nothing reaches the wire as an offer and nothing is retried without the tab', async () => {
    const c = await chain({ world: { boundOrigin: true } });
    feedStub.capture = sharedCapture();
    await c.win.prepareMicrophone();
    expect(await c.live.start()).toEqual({ status: 'refused', reason: 'windows_context_unavailable' });
    expect(c.w.tap.sent.filter(frame => frame.type === 'jarvis.live.offer')).toEqual([]);
    expect(c.w.harness.service.creates).toEqual([]);
    expect(await c.live.state()).toMatchObject({ mode: 'idle' });
    expect(c.outbound).toEqual([]);
    expectNoAuthority(c.w, c.seen);
  }, TEST_MS);

  // SIMULATED: the app is one connected client whose snapshot lists one tab, and `workspace-snapshot` is what the page publishes when Dan moves.
  async function movingCall(entry?: HostEntry, placed = true) {
    const c = await chain({ world: { boundOrigin: true }, ...(entry ? { entry } : {}) });
    const workspace = c.w.harness.app.workspaceCommands;
    const connection = workspace.connect(ownerId, () => true, false, windowsClient);
    cleanups.push(() => { connection.close(); });
    const app = connection.sessionId;
    expect(workspace.updateSnapshot(ownerId, app, { device: { kind: 'desktop' }, windows: [{ viewId: tabOne, title: 'Tab one' }], contextPanelOpen: false } as never, windowsClient)).toBe(true);
    let named = placed;
    feedStub.resolve = (captured: any) => (named ? { sessionId: app, surface: captured.surface, ...(captured.tabId ? { tabId: captured.tabId } : {}) } : undefined);
    const { sid } = await enterChained(c, 1);
    named = true;
    const moves = () => c.w.tap.sent.filter(frame => frame.type === 'jarvis.live.windows.context');
    const show = async (capture: Frame) => {
      feedStub.capture = capture;
      await c.call('owner-window', 'owner:workspace-snapshot', {});
      await quiet();
    };
    return { c, app, sid, moves, show };
  }
  const onDesktop = { lease: 'lease-1', surface: 'desktop' };
  const onTab = { lease: 'lease-1', surface: 'browser', tabId: tabOne };

  it.skipIf(!hostAdvertises || !hostFollows)('a call follows Dan to the tab he switches to: the host uses the new place for the next ask, no grant travels, an unchanged place is not sent twice and another app session is never followed', async () => {
    const { c, app, sid, moves, show } = await movingCall();
    await show(onDesktop);
    expect(moves()).toEqual([]);

    await show(onTab);
    expect(moves()).toEqual([{ type: 'jarvis.live.windows.context', revision: 1, windowsOrigin: { sessionId: app, surface: 'browser', tabId: tabOne } }]);
    await until(() => c.w.tap.received.some(frame => frame.type === 'jarvis.live.windows.context.result'), 'the answer');
    expect(c.w.tap.received.find(frame => frame.type === 'jarvis.live.windows.context.result')).toEqual({ type: 'jarvis.live.windows.context.result', revision: 1, applied: true });
    const onTabAsk = await spokenOrigin(c.w, sid, 1);
    expect(onTabAsk).toEqual({ clientId: windowsClient, ownerId, surface: 'browser', tabId: tabOne, liveWork: expect.anything(), ...heldKey });
    expect(onTabAsk?.held?.()).toBe(holds(true));

    await show(onTab);
    await show({ lease: 'lease-2', surface: 'desktop' });
    expect(moves()).toHaveLength(1);

    await show(onDesktop);
    expect(moves().at(-1)).toEqual({ type: 'jarvis.live.windows.context', revision: 2, windowsOrigin: { sessionId: app, surface: 'desktop' } });
    await until(() => c.w.tap.received.filter(frame => frame.type === 'jarvis.live.windows.context.result').length === 2, 'the second answer');
    // One work turn runs at a time: the first ask finishes before the next one is made.
    c.w.harness.held.get(c.w.harness.started[0]!.callId)!('Done.');
    const onDesktopAsk = await spokenOrigin(c.w, sid, 2);
    expect(onDesktopAsk).toEqual({ clientId: windowsClient, ownerId, surface: 'desktop', liveWork: expect.anything(), ...heldKey });
    // Moving ends nothing: what was asked on the tab is still held while the call is.
    expect([onDesktopAsk?.held?.(), onTabAsk?.held?.()]).toEqual([holds(true), holds(true)]);

    // SIMULATED: the host says it could not take that update, so the same place is offered again.
    c.w.tap.inject({ type: 'jarvis.live.windows.context.result', revision: 2, applied: false });
    await show(onDesktop);
    expect(moves().map(frame => frame.revision)).toEqual([1, 2, 3]);
    expectNoAuthority(c.w, c.seen);
    await c.live.stop();
    await until(() => onDesktopAsk?.held?.() !== true, 'the ended call to hold nothing');
    expect([onDesktopAsk?.held?.(), onTabAsk?.held?.()]).toEqual([holds(false), holds(false)]);
  }, TEST_MS);

  it.skipIf(!hostAdvertises)('a host that does not say it takes a moved place is sent none', async () => {
    const { moves, show } = await movingCall({ windowsContextUpdates: undefined });
    await show(onTab);
    expect(moves()).toEqual([]);
  }, TEST_MS);

  it.skipIf(!hostAdvertises)('a call that began without a place is never given one later', async () => {
    const { moves, show } = await movingCall({ windowsContextUpdates: true }, false);
    await show(onTab);
    expect(moves()).toEqual([]);
  }, TEST_MS);

  it.skipIf(!hostShares || !hostFollows)('a call with a shared tab follows Dan away from it with the place alone: the grant stays with its tab and is not sent again, and ending the share takes access only from what carried it', async () => {
    const { w, press, app, stopSharing } = await originWorld();
    press.resolve = async () => originNamed(app.sessionId, tabOne, tabGrant);
    const { sid } = await enterLive(w, { sharing: 'taken' });
    const shared = await spokenOrigin(w, sid, 1);
    expect(shared?.grant).toBe(tabGrant);
    w.harness.held.get('call-1')!('Done.');
    await until(() => w.tap.received.filter(frame => frame.type === 'jarvis.live.work.finished').length === 1, 'the first ask to finish');
    press.follow = async () => ({ sessionId: app.sessionId, surface: 'desktop' });
    await w.trial.contextChanged();
    await until(() => w.tap.received.some(frame => frame.type === 'jarvis.live.windows.context.result'), 'the answer');
    expect(w.tap.sent.filter(frame => frame.type === 'jarvis.live.windows.context')).toEqual([{ type: 'jarvis.live.windows.context', revision: 1, windowsOrigin: { sessionId: app.sessionId, surface: 'desktop' } }]);
    expect(press.revoked).toEqual([]);
    expect(shared?.held?.()).toBe(holds(true));
    expect(await stopSharing()).toEqual({ status: 'ended' });
    expect(shared?.held?.()).toBe(holds(false));
    const moved = await spokenOrigin(w, sid, 2);
    expect(moved).toEqual({ clientId: windowsClient, ownerId, surface: 'desktop', liveWork: expect.anything(), ...heldKey });
    expect([moved?.held?.(), shared?.held?.()]).toEqual([holds(true), holds(false)]);
  }, TEST_MS);
});

// The chain that was missing: the panel's own stop to the host's own answer. Everything between the page's `panelBrowser` call and the host's socket is the app's code: preload.cjs, the REAL browser panel (electron/panel-browser.mjs: its tabs, its
// share and close paths, its grants, its `onShareChange`), owner-service.mjs (`holds`, `voiceContextChanged`, `revokeShare`), live-trial-main.mjs, live-trial.mjs, live-transport.mjs, a real WebSocket and the host's real Live entry and workspace broker.
// SIMULATED, and named as such: the WebView2 helper (a fake child process) and the page it reports, the Electron IPC bus and its window, and the workspace feed, which a stub replaces with the two rules the real one applies to a Live call (workspace-feed.mjs
// `captureOrigin`: the press captures the panel's share of the tab; `liveGrant`: that grant is handed on only while the panel still shares the tab under it).
describe.skipIf(!hostShares)('Windows Live trial: Dan takes a shared tab back in the REAL browser panel and the real host stops naming it', () => {
  async function sharedCall() {
    const released: Array<[string, string]> = [];
    const mark: { c?: Chain } = {};
    const c = await chain({ world: { boundOrigin: true }, panel: true, revokeShare: (tabId, grant) => { released.push([tabId, grant]); mark.c?.w.tap.order.push('windows.revoke'); } });
    mark.c = c;
    const panel: any = c.browser!.panel;
    // Dan opens the tab, it is placed and loaded, and he turns Share on, all through the page's own bridge.
    await c.win.panelBrowser(tabOne, 'navigate', 'https://example.com/');
    await c.win.panelBrowser(tabOne, 'bounds', { x: 10, y: 20, width: 100, height: 50 });
    c.browser!.helpers[0]!.say({ type: 'state', tab: tabOne, url: 'https://example.com/', title: 'Example', back: false, forward: false, loading: false, readable: true });
    await quiet();
    await c.win.panelBrowser(tabOne, 'share', true);
    const grant: string = panel.sharedContext(tabOne).windowsTab.grant;
    const workspace = c.w.harness.app.workspaceCommands;
    const connection = workspace.connect(ownerId, () => true, false, windowsClient);
    cleanups.push(() => { connection.close(); });
    expect(workspace.updateSnapshot(ownerId, connection.sessionId, { device: { kind: 'desktop' }, windows: [{ viewId: tabOne, title: 'Tab one' }], contextPanelOpen: false } as never, windowsClient)).toBe(true);
    feedStub.capture = { lease: 'lease-1', surface: 'browser', tabId: tabOne, share: panel.sharedContext(tabOne) };
    feedStub.resolve = () => ({ sessionId: connection.sessionId, surface: 'browser', tabId: tabOne });
    feedStub.grant = (captured: any) => {
      const held = captured?.share?.windowsTab?.grant;
      return held && panel.sharedContext(captured.tabId, held)?.windowsTab.grant === held ? held : undefined;
    };
    await c.win.prepareMicrophone();
    expect(await c.live.start()).toEqual({ status: 'started', mode: 'live', video: false, sharing: 'taken' });
    const sid = c.w.harness.sid();
    await until(() => c.w.harness.service.attached(sid), 'the sideband');
    await until(() => c.w.events.filter(event => event.type === `${TYPED}.ready`).length === 1, 'typed ready');
    return { c, panel, grant, released, sid, connection, channel: workspace.windowsBrowser };
  }
  const finished = (c: Chain, n: number) => until(() => c.w.tap.received.filter(frame => frame.type === 'jarvis.live.work.finished').length === n, `ask ${n} to finish`);

  it('the panel\'s own share is what the first offer names, and ending the call renews the tab\'s grant while the tab stays shared', async () => {
    const { c, panel, grant, released, connection } = await sharedCall();
    expect(c.w.tap.sent).toEqual([{ type: 'jarvis.live.offer', sdp: expect.stringContaining('v=0'), windowsOrigin: { sessionId: connection.sessionId, surface: 'browser', tabId: tabOne }, windowsTabGrant: grant }]);
    expect(released).toEqual([]);
    await c.live.stop();
    expect(released).toEqual([[tabOne, grant]]);
    // The panel's revokeShare gave the still-shared tab a new grant: the one the call held is dead, and the page was never told either.
    const renewed = panel.sharedContext(tabOne);
    expect(renewed.windowsTab.grant).not.toBe(grant);
    expect(panel.sharedContext(tabOne, grant)).toBeUndefined();
    expectNoAuthority(c.w, c.seen);
    expect(JSON.stringify(c.seen)).not.toContain(grant);
  }, TEST_MS);

  it.each([
    ['turns Share off', (c: Chain) => c.win.panelBrowser(tabOne, 'share', false)],
    ['closes the tab', (c: Chain) => c.win.panelBrowser(tabOne, 'close')],
  ])('Dan %s mid-call: the grant is released and the one unshare frame is on the wire before the panel call returns, the host revokes it and says so, the call goes on, and the next spoken ask names the tab and no grant', async (_how, take) => {
    const { c, panel, grant, released, sid, channel } = await sharedCall();
    const first = await spokenOrigin(c.w, sid, 1);
    expect(first?.grant).toBe(grant);
    expect(first?.held?.()).toBe(holds(true));
    c.w.harness.held.get('call-1')!('Done.');
    await finished(c, 1);
    const sent = c.w.tap.sent.length;

    await take(c);
    expect(panel.sharedContext(tabOne)).toBeUndefined();
    expect(released).toEqual([[tabOne, grant]]);
    expect(c.w.tap.order.slice(-2)).toEqual(['windows.revoke', 'frame:jarvis.live.windows.unshare']);
    expect(c.w.tap.sent).toHaveLength(sent + 1);
    const frame = c.w.tap.sent.at(-1)!;
    expect(frame).toEqual({ type: 'jarvis.live.windows.unshare', requestId: expect.stringMatching(/^live-\d+$/u) });
    await until(() => c.w.tap.received.some(received => received.type === 'jarvis.live.windows.unshared'), 'the host to answer');
    expect(c.w.tap.received.filter(received => received.type === 'jarvis.live.windows.unshared')).toEqual([{ type: 'jarvis.live.windows.unshared', requestId: frame.requestId, status: 'ended' }]);
    expect(channel.isRevoked(grant)).toBe(true);
    expect(await c.live.state()).toMatchObject({ mode: 'live' });
    expect(liveEnded(c.w)).toEqual([]);

    const asked = await spokenOrigin(c.w, sid, 2);
    expect(asked).toMatchObject({ surface: 'browser', tabId: tabOne, liveWork: { callId: 'call-2' } });
    expect(asked).not.toHaveProperty('grant');
    expect([asked?.held?.(), first?.held?.()]).toEqual([holds(true), holds(false)]);
    expect(loggedAll(c.w, 'voice.live_entry.windows_context', '"outcome":"unshared"')).toBe(1);
    expect(JSON.stringify([c.seen, c.w.harness.logs])).not.toContain(grant);
    expectNoAuthority(c.w, c.seen);

    await c.live.stop();
    expect(released).toEqual([[tabOne, grant]]);
    expect(c.w.tap.sent.filter(each => each.type === 'jarvis.live.windows.unshare')).toHaveLength(1);
  }, TEST_MS);

  it('Share on again in the same call is a new grant the call never learned: nothing is sent, the next ask still names no grant, and only a new call can use it', async () => {
    const { c, panel, grant, sid, channel } = await sharedCall();
    await c.win.panelBrowser(tabOne, 'share', false);
    await until(() => c.w.tap.received.some(received => received.type === 'jarvis.live.windows.unshared'), 'the host to answer');
    const sent = c.w.tap.sent.length;
    await c.win.panelBrowser(tabOne, 'share', true);
    await quiet();
    const again: string = panel.sharedContext(tabOne).windowsTab.grant;
    expect(again).not.toBe(grant);
    expect(c.w.tap.sent).toHaveLength(sent);
    expect(channel.isRevoked(again)).toBe(false);
    const asked = await spokenOrigin(c.w, sid, 1);
    expect(asked).toMatchObject({ surface: 'browser', tabId: tabOne });
    expect(asked).not.toHaveProperty('grant');
    expect(asked?.held?.()).toBe(holds(true));
    expect(await c.live.state()).toMatchObject({ mode: 'live' });
    expect(JSON.stringify(c.seen)).not.toContain(again);
    await c.live.stop();
  }, TEST_MS);

  it('a share that begins and ends on another tab leaves the call and its tab alone', async () => {
    const { c, panel, grant, released, sid } = await sharedCall();
    const other = 'web-00000000-0000-4000-8000-000000000002';
    await c.win.panelBrowser(other, 'navigate', 'https://example.org/');
    await c.win.panelBrowser(other, 'bounds', { x: 10, y: 20, width: 100, height: 50 });
    c.browser!.helpers[0]!.say({ type: 'state', tab: other, url: 'https://example.org/', title: 'Other', back: false, forward: false, loading: false, readable: true });
    await quiet();
    await c.win.panelBrowser(other, 'share', true);
    await c.win.panelBrowser(other, 'share', false);
    await quiet();
    expect(c.w.tap.sent.filter(frame => frame.type === 'jarvis.live.windows.unshare')).toEqual([]);
    expect(released).toEqual([]);
    expect(panel.sharedContext(tabOne, grant)?.windowsTab.grant).toBe(grant);
    const asked = await spokenOrigin(c.w, sid, 1);
    expect(asked?.grant).toBe(grant);
    expect(asked?.held?.()).toBe(holds(true));
    await c.live.stop();
    await until(() => asked?.held?.() !== true, 'the ended call to hold nothing');
    expect(asked?.held?.()).toBe(holds(false));
  }, TEST_MS);
});
