// Runs the Windows Live WebRTC prototype against the real backend broker `src/voice/live-webrtc.ts` at a pinned revision, offline and hidden.
//   node scripts/check-live-webrtc.mjs [<backend revision>]   (default: JARVIS_LIVE_REV or the revision below)
// It exports that revision of the backend with `git archive` into a throwaway folder, links the dependencies already installed in the main
// checkout, first runs the revision's own live-webrtc.test.ts unmodified (the broker is intact), then adds scripts/live-webrtc/live-webrtc-windows.fixture.ts
// as a test and runs it with the backend's own Vitest (which only lets a test reach loopback). The fixture starts scripts/live-webrtc/peer-host.cjs,
// a hidden, offscreen, muted Electron window whose page holds real Chromium RTCPeerConnections with synthetic audio and video.
// REAL: the broker (unmodified, through its injected ports), the Chromium peers, their SDP, transceivers, replaceTrack and close, and every counter,
// timing and level measured in the page. SIMULATED: the transport between the peers (an in-page pipe, no ICE, no UDP, no network), Foundry and its
// sideband, the provider's speech, the broker's clock and the tools. No camera, microphone, screen, recording, audible output, credential or outside
// host is used, nothing is saved, installed, pushed or sent, and the folder is removed afterwards. It is not part of any build or of CI.
//
//   node scripts/check-live-webrtc.mjs --typed [<backend revision>]   (default revision 595ec3317)
// The typed-text check. It also copies this checkout's real Windows voice transport (electron/voice-transport.mjs, shared/voice-text-wire.mjs) and
// scripts/live-webrtc/live-typed-path.mjs into the folder, runs the revision's own live-webrtc.test.ts unmodified, then scripts/live-webrtc/live-typed-windows.fixture.ts,
// which replays the revision's live-handshake.fixture.json through the real Windows client and types a correction over the real transport.
// REAL: everything above, the Windows voice transport and its wire module, and a loopback WebSocket from the transport to the relay. SIMULATED: the relay and
// host binding that sit behind that socket (the app has no such host yet), the provider, Foundry, History and the follow-up reply.
//
//   node scripts/check-live-webrtc.mjs --handoff [<backend revision>] [--contracts <revision>]   (default backend fc93067a5, contracts 54b3cfb70)
// The typed-handoff check (v2): "speak, type once, carry on aloud in one Live call". 0a535c8b0 REMOVES the context-only append: a Send is one saved message, one existing
// Jarvis turn on the broker's ask lane, one stored text answer and at most one `session.commentary.append` of that answer; speech stays unknown. fc93067a5 (the default)
// adds the handshake on top of it, unchanged for typed: `ready` carries jarvisSessionId, grantId and epoch on connect and on every resume, so a hangup or a stop is addressable
// from `ready` alone; a close the broker could not confirm is reported as an orphan; and the pinned live-handshake.fixture.json (SHA-256 verified here) is the shared entry the clients replay.
// It runs, unmodified, the revision's live-webrtc.test.ts, live-handshake.test.ts, live-typed-input.test.ts and live-typed-outbound.test.ts (the broker and the host module are intact),
// then the --typed suite above (live-typed-windows.fixture.ts, which at fc93067a5 replays the 25-step live-handshake.fixture.json: immediate hangup, stale epoch, wrong grant and
// retained work), then scripts/live-webrtc/live-handoff-windows.fixture.ts. That file replays the revision's
// live-typed-handoff.fixture.json (v2) through the real Windows voice transport, with the revision's own live-typed-input.ts as the host module behind a loopback
// WebSocket, and drives the real broker in one continuity test. The typed schemas come from `--contracts` (54b3cfb70 knows microphoneSuspended; 0a535c8b0's and fc93067a5's own
// contracts do not): that revision's packages/contracts replaces the backend revision's in the export. Without an explicit backend revision it is the pair above.
// REAL: the Windows voice transport and wire module, the revision's host module and broker (unmodified), the pinned contracts, the Chromium peers and a loopback WebSocket.
// SIMULATED: the relay and sign-in, History and the shared-storage receipt on its rows (no store provides it today), Foundry and its acknowledgements, the provider,
// every injected frame, and the host binding (live-typed-path.mjs).
//
//   node scripts/check-live-webrtc.mjs --offline [<backend revision>] [--contracts <revision>]   (same defaults as --handoff)
// The same pair WITHOUT Chromium: no Electron is looked up or started (LIVE_WEBRTC_CHROMIUM=0). It runs the pinned live-trial-config, live-foundry-trial, live-webrtc,
// live-handshake, live-typed-input and live-typed-outbound tests unmodified (the broker, the trial ports and the host module are intact and agree with the contracts), then only the
// scripted replay of live-handoff-windows.fixture.ts and the device adapter's own checks (live-device-adapter.js in a plain Node vm). Skipped: live-typed-windows.fixture.ts,
// the trial tests and the broker tests, which need the hidden Electron host.
//
//   node scripts/check-live-webrtc.mjs --trial [<backend revision>] [--contracts <revision>]   (same defaults as --handoff)
// The explicit Live trial through the shared Voice controls. It runs, unmodified, the revision's live-trial-config.test.ts and live-foundry-trial.test.ts (the strict loopback
// Foundry service, the trial session body and the trial ports are intact), then the whole --handoff suite above as a regression, in which the same live-handoff-windows.fixture.ts
// also runs its trial tests: the pinned broker over the REAL trial ports against the strict service, the device handlers on the Chromium peers, and
// `createLiveTrialControls` (live-typed-path.mjs) as the Voice start, End and typed-text controls.
// REAL: the pinned trial builder, ports and strict loopback service (a real HTTP and WebSocket server on 127.0.0.1), the broker, the host module, the Windows voice transport.
// SIMULATED: the authenticated host (grant, the stamped hangup, closing an orphaned session), the relay and History, Foundry's behaviour and the
// provider's speech, Realtime (a spy), and the trial controls themselves (a prototype of what Voice would do, not the shipped hook).
//
//   node scripts/check-live-webrtc.mjs --client [<backend revision>] [--contracts <revision>]   (default host cb339f209, the Live trial candidate whose apps/backend is origin/main 0189047f0's; 1247e32a5 takes the Windows origin without saying so; b871710ab says so in its entry frame; d6ba0e83d also lets Dan take the shared tab back; 2b0cd93e3 (merged) advertises shares and takes continuous video; no Chromium)
// The actual Windows client of the optional Live call, against the authenticated host. The oracle is the pinned live-entry-client.testkit.ts (cb339f209, or 1247e32a5, b871710ab, d6ba0e83d and 2b0cd93e3 for the hosts that take the Windows origin), live-typed-client.testkit.ts (a04ce632a) and
// live-foundry-fake.testkit.ts (c74e7717c); the host is cb339f209 itself, which holds all of them, the press binding (saveVoicePress binds a press to the owner, the original conversation, kind voice, its id and one hash),
// the broker's typed lookup `typed_<messageId>` with its stop by `all_work` and its one outcome, and the return after a lost socket. A lost socket keeps the conversation open on the host for that return; the Windows client never
// returns (it ends honestly and a deliberate new Start is a new call, which ends the kept conversation); a press the store cannot take is a definitive `rejected` receipt on a call that stays open. `--only <file part>` and
// `--grep <test name>` narrow a run for debugging and are never a verdict. The three testkits must be byte-identical (git blob) at their commit and at the revision under test, and the host's live-entry.test.ts must be the pinned
// blob, or the run stops. The runner derives the host's own harness (everything before the first top-level describe of live-entry.test.ts) as live-entry-harness.test.ts, runs
// the host's own live-entry.test.ts, live-webrtc.test.ts, live-typed-input.test.ts and live-typed-outbound.test.ts unmodified, then scripts/live-webrtc/live-client-windows.fixture.ts, which drives electron/live-transport.mjs and electron/live-trial.mjs over a real loopback
// /voice/live WebSocket, and the app's own main/preload binding (owner-service, live-trial-main, both preloads) over a fake IPC bus. REAL: the host app, its authentication (a Windows
// owner-session token, the Windows scope header, both subprotocols), grant, epochs, broker, typed press path and the shared receipt rules; the Windows transport, wire module and
// socket; the main/preload handlers; the host revision's strict contracts. SIMULATED: the owner token, the media (a fake peer, no ICE or DTLS), Foundry, the in-memory store, the work turn,
// Realtime (a spy), History, the Electron module and IPC bus, the workspace feed, the socket loss (a clean close) and every frame the rig injects or forges. No Electron or Chromium is looked up.
// Known host baseline: none at cb339f209, 1247e32a5, b871710ab, d6ba0e83d, 2b0cd93e3, 5a0e48aaa, 0bd7fdf63, 515948461, b0268ba83, 87c538ea4 or 357058864. Any failure of the host's own unmodified live-entry.test.ts stops the run (knownHostDefects below is empty). Only a host whose entry frame advertises BOTH `windowsContext: true`
// (b871710ab) and `windowsUnshare: true` (d6ba0e83d) runs the fixture's shared-tab tests (LIVE_CLIENT_CONTEXT=1 and LIVE_CLIENT_UNSHARE=1); on the older hosts the same fixture proves that the client sends nothing new and says so to Dan, because cb339f209 ends a call that carries an extra field (LIVE_CLIENT_STRICT=1).
// A host whose entry frame lists `shares` (2b0cd93e3, LIVE_CLIENT_SHARES=1) also runs the fixture's video cases: a `screen` or `camera` offer, Stop and resume in one epoch with the real capture track ended first, a revoke that is answered with `stopped`; 2b0cd93e3 advertises no `windowsUnshare`, so a video share names no tab on it (the fixture proves the same on every host with a bent entry); on every other host the client sends the audio-only offer. A host whose entry also advertises `reserveVideo: true` (b0268ba83, current main; 515948461, #2701 merged on main and pinned by its own commit; 0bd7fdf63, the candidate it merged; and its earlier candidate 5a0e48aaa; LIVE_CLIENT_RESERVE=1) additionally runs the fixture's mid-call video cases: the offer keeps an empty send-only video section (`ready.video` only says it was negotiated: nothing is shared, so nothing is stopped or announced for it) and Dan chooses camera or screen later, also while a lookup and the provider's work keep running, and the conversation goes on through every switch; his Stop ends the capture track on this PC first and only then sends `stopped`, and the call stays.
// A host whose entry frame says `homeBriefingVersion: 1` (87c538ea4, current main, #2707; LIVE_CLIENT_BRIEFING=1) also runs the fixture's Home-briefing cases: a press from Home names the exact card (`{id, revision}`) on the first offer only, the host's `stale_briefing` and `briefing_unavailable` refusals end the press with nothing started and no second offer, and its first-ask words (`jarvis.voice.home_briefing`: `stale`, `unavailable`) reach the page once each on a call that stays open. On every host the fixture proves that a host that did not say it reads Home is never sent a card: the press is refused before any offer. SIMULATED: the host's own first-ask check is not exported by the harness cut, so the frames it sends are injected; the host's unmodified live-entry.test.ts covers its emission.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, rmdirSync, statSync, symlinkSync, copyFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const windows = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const option = name => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1]; };
const trial = args.includes("--trial");
const offline = args.includes("--offline");
const handoff = trial || offline || args.includes("--handoff");
const client = args.includes("--client");
const typed = handoff || args.includes("--typed");
const noChromium = offline || client;
const positional = args.filter((arg, at) => !arg.startsWith("--") && !["--contracts", "--only", "--grep"].includes(args[at - 1]))[0] || process.env.JARVIS_LIVE_REV;
// A debugging aid, never part of a verdict: run only the test files whose name contains `--only`, and in them only the tests whose name matches `--grep`.
const only = option("--only");
const grep = option("--grep");
const revision = positional || (client ? "cb339f209" : handoff ? "fc93067a5" : typed ? "595ec3317" : "650458f5d");
// The oracle: each testkit the Windows client is checked against lives at the commit named here, and the host revision must carry the very same bytes (git blob ids). The entry client
// (it names the owner of the device, binds a typed send to the conversation of the call it left on and returns to the conversation a lost socket kept) and its host's own live-entry.test.ts are cb339f209's;
// the Foundry fake is c74e7717c's and the typed client is a04ce632a's (it adds the History binding of a press: the full storage binding, read as the owner). The host's own live-entry.test.ts is pinned too, because the runner
// cuts its harness out of it. cb339f209 is the Live trial candidate; its apps/backend is origin/main 0189047f0's (tree 12af691ce79f), so 0189047f0 passes the same check. It holds the broker, the typed lookup and the press binding
// itself: the lookup tests and the broker's own tests run. Its live-entry.test.ts keeps the conversation of a lost socket open for a return and answers a press the store cannot take with a definitive refusal.
// A revision whose entry client is not the pinned bytes is refused. Known host baseline: tests of the host's own live-entry.test.ts that fail with no Windows code involved, reported as HOST BASELINE and never allowed to hide
// another failure; there are none at cb339f209.
const ENTRY_TESTKIT = "apps/backend/src/voice/live-entry-client.testkit.ts";
const TYPED_TESTKIT = { "apps/backend/src/voice/live-typed-client.testkit.ts": { commit: "a04ce632a", blob: "a15e016c370eda1cacd9a65f4f1758e92ee50640" }, "apps/backend/src/voice/live-foundry-fake.testkit.ts": { commit: "c74e7717c", blob: "c1202f80572d2eefc097d0a58ef560dd4d92ad74" } };
// Merged main's Foundry fake also takes the Responses `reasoning` and `text` settings (#2738) and answers a send-only video offer receive-only (#2744).
const CURRENT_TESTKITS = { [ENTRY_TESTKIT]: { commit: "87c538ea4", blob: "622a8f12c335a6174dbc082406b1bc98ad5d3091" }, ...TYPED_TESTKIT, "apps/backend/src/voice/live-foundry-fake.testkit.ts": { commit: "7250c3988", blob: "c71205d892a116595d878f7221fe99204ad5b01c" } };
// Fifteen oracles. The five newest share the current testkits and differ in the host: 60cdee5e2 (the PC control round: the same live-entry.ts, live-webrtc.ts, live-typed-input.ts and contracts as 357058864, only its own live-entry.test.ts differs), 357058864 and 40acedd09 advertise `windowsUnshare` and `windowsContextUpdates`,
// a157f071c (main) and 059cd5086 (main before it) do neither, and only 357058864 and 60cdee5e2 put `held()` on every spoken Windows origin,
// which turns false when the call ends or reconnects, or the share the request carried is revoked (`held: true`, LIVE_CLIENT_HELD=1); the fixture requires that exact key on such a host and no such key on every older one.
// The ten older ones exist because the entry client testkit changed with the host that takes the Windows origin on the first offer (1247e32a5), that host's entry frame says so only from b871710ab on (`windowsContext: true`), only from d6ba0e83d does it
// also let Dan take the shared tab back (`windowsUnshare: true`; its testkits are unchanged from b871710ab's, only its own live-entry.test.ts differs), 2b0cd93e3 (the merge of the video host) advertises `shares` and takes video (its entry testkit and its own test differ),
// and only 5a0e48aaa, its final form 0bd7fdf63, its merge 515948461 (main, #2701: pinned by its own commit, with the Live and contract files of the reviewed candidate 7908da068, and the same live-entry.ts, live-webrtc.ts, entry testkit and live-entry.test.ts bytes as 0bd7fdf63; only the parity-world testkit, which the Windows client does not use, differs) and main's b0268ba83 (the visual-decisions change: the same testkits, only live-entry.test.ts differs) also advertise `reserveVideo` (LIVE_CLIENT_RESERVE=1): a call may reserve the video section and choose camera or screen mid-call, switching by stopping and choosing.
// All carry the entry testkit 5c42e291b, which differs from the video host's c9511f7f4 only by the offer's `reserveVideo` key, except 87c538ea4 (main, #2707, the same live-entry.ts, live-entry-client testkit and live-entry-trial.ts bytes as the reviewed backend candidate a3931ce29): its entry testkit 622a8f12c adds the offer's `homeBriefingRef` and the host advertises `homeBriefingVersion: 1` when it can read Home (LIVE_CLIENT_BRIEFING=1). Each one's own live-entry.test.ts differs from the others' (a usage fixture, then the visual decisions, then the Home briefing), so each is pinned with its own host test and 87c538ea4, the newest, is tried first:
// a revision is judged against the oracle named by its own commit first, and otherwise against the first whose testkits it carries byte for byte, newest first. `context` and `unshare` are what the host's entry frame advertises (LIVE_CLIENT_CONTEXT=1 and
// LIVE_CLIENT_UNSHARE=1 run the fixture's shared-tab tests; the others prove that the client then sends nothing new, and says so to Dan), `strict` is a host that ENDS a call for an offer key it does not know (LIVE_CLIENT_STRICT=1 runs the fixture's proof of why none is sent).
const oracles = [
  {
    name: "60cdee5e2",
    commit: "60cdee5e2",
    context: true,
    unshare: true,
    shares: true,
    reserve: true,
    briefing: true,
    strict: false,
    held: true,
    testkits: CURRENT_TESTKITS,
    host: { file: "apps/backend/src/voice/live-entry.test.ts", blob: "2bd72b2a63dffa064e1c45241e77a0890e3d2a9a" },
    knownHostDefects: [],
  },
  {
    name: "357058864",
    commit: "357058864",
    context: true,
    unshare: true,
    shares: true,
    reserve: true,
    briefing: true,
    strict: false,
    held: true,
    testkits: CURRENT_TESTKITS,
    host: { file: "apps/backend/src/voice/live-entry.test.ts", blob: "e831d1618ffd60fb5ff2675f317ec270e8458a72" },
    knownHostDefects: [],
  },
  {
    name: "40acedd09",
    commit: "40acedd09",
    context: true,
    unshare: true,
    shares: true,
    reserve: true,
    briefing: true,
    strict: false,
    testkits: CURRENT_TESTKITS,
    host: { file: "apps/backend/src/voice/live-entry.test.ts", blob: "9601204e5c83cd42558ae7c19e28490992414329" },
    knownHostDefects: [],
  },
  {
    name: "a157f071c",
    commit: "a157f071c",
    context: true,
    unshare: false,
    shares: true,
    reserve: true,
    briefing: true,
    strict: false,
    testkits: CURRENT_TESTKITS,
    host: { file: "apps/backend/src/voice/live-entry.test.ts", blob: "4110f920b995ee05480f8de36af0f29d1308c62a" },
    knownHostDefects: [],
  },
  {
    name: "059cd5086",
    commit: "059cd5086",
    context: true,
    unshare: false,
    shares: true,
    reserve: true,
    briefing: true,
    strict: false,
    testkits: CURRENT_TESTKITS,
    host: { file: "apps/backend/src/voice/live-entry.test.ts", blob: "4d5af0d2260747fbae91307fe6d6c3bfb4e14da6" },
    knownHostDefects: [],
  },
  {
    name: "87c538ea4",
    commit: "87c538ea4",
    context: true,
    unshare: false,
    shares: true,
    reserve: true,
    briefing: true,
    strict: false,
    testkits: { [ENTRY_TESTKIT]: { commit: "87c538ea4", blob: "622a8f12c335a6174dbc082406b1bc98ad5d3091" }, ...TYPED_TESTKIT },
    host: { file: "apps/backend/src/voice/live-entry.test.ts", blob: "e1d5d559a26274b17681fbe9fd2e86f67d69eba1" },
    knownHostDefects: [],
  },
  {
    name: "b0268ba83",
    commit: "b0268ba83",
    context: true,
    unshare: false,
    shares: true,
    reserve: true,
    strict: false,
    testkits: { [ENTRY_TESTKIT]: { commit: "b0268ba83", blob: "5c42e291ba35643dc42129c63f1e74dceb4072ae" }, ...TYPED_TESTKIT },
    host: { file: "apps/backend/src/voice/live-entry.test.ts", blob: "9fd777d2e39a7fcc3fbb5f59ff905ef9d44b0643" },
    knownHostDefects: [],
  },
  {
    name: "515948461",
    commit: "515948461",
    context: true,
    unshare: false,
    shares: true,
    reserve: true,
    strict: false,
    testkits: { [ENTRY_TESTKIT]: { commit: "515948461", blob: "5c42e291ba35643dc42129c63f1e74dceb4072ae" }, ...TYPED_TESTKIT },
    host: { file: "apps/backend/src/voice/live-entry.test.ts", blob: "de2a56e8e8c76b21695f4de3283a33fb31d0da0d" },
    knownHostDefects: [],
  },
  {
    name: "0bd7fdf63",
    commit: "0bd7fdf63",
    context: true,
    unshare: false,
    shares: true,
    reserve: true,
    strict: false,
    testkits: { [ENTRY_TESTKIT]: { commit: "0bd7fdf63", blob: "5c42e291ba35643dc42129c63f1e74dceb4072ae" }, ...TYPED_TESTKIT },
    host: { file: "apps/backend/src/voice/live-entry.test.ts", blob: "de2a56e8e8c76b21695f4de3283a33fb31d0da0d" },
    knownHostDefects: [],
  },
  {
    name: "5a0e48aaa",
    commit: "5a0e48aaa",
    context: true,
    unshare: false,
    shares: true,
    reserve: true,
    strict: false,
    testkits: { [ENTRY_TESTKIT]: { commit: "5a0e48aaa", blob: "5c42e291ba35643dc42129c63f1e74dceb4072ae" }, ...TYPED_TESTKIT },
    host: { file: "apps/backend/src/voice/live-entry.test.ts", blob: "2201bf8663f95371f15d80159e7bc59f5268c8e2" },
    knownHostDefects: [],
  },
  {
    name: "2b0cd93e3",
    commit: "2b0cd93e3",
    context: true,
    unshare: false,
    shares: true,
    strict: false,
    testkits: { [ENTRY_TESTKIT]: { commit: "2b0cd93e3", blob: "c9511f7f49b3a323ccdb294009d5692891cc8ddc" }, ...TYPED_TESTKIT },
    host: { file: "apps/backend/src/voice/live-entry.test.ts", blob: "b110f854fce66736017f8d81395088c3ca4e0ba5" },
    knownHostDefects: [],
  },
  {
    name: "d6ba0e83d",
    commit: "d6ba0e83d",
    context: true,
    unshare: true,
    strict: false,
    testkits: { [ENTRY_TESTKIT]: { commit: "d6ba0e83d", blob: "8d3195d860fa2cd363da0ec5dd02b24c0f82e367" }, ...TYPED_TESTKIT },
    host: { file: "apps/backend/src/voice/live-entry.test.ts", blob: "aab148e4c81a0ee5cd3abb778110acd15ad95b30" },
    knownHostDefects: [],
  },
  {
    name: "b871710ab",
    commit: "b871710ab",
    context: true,
    unshare: false,
    strict: false,
    testkits: { [ENTRY_TESTKIT]: { commit: "b871710ab", blob: "8d3195d860fa2cd363da0ec5dd02b24c0f82e367" }, ...TYPED_TESTKIT },
    host: { file: "apps/backend/src/voice/live-entry.test.ts", blob: "215aa9a5d0bf6cf3bd0d616a787f636ba76dda88" },
    knownHostDefects: [],
  },
  {
    name: "1247e32a5",
    commit: "1247e32a5",
    context: false,
    unshare: false,
    strict: false,
    testkits: { [ENTRY_TESTKIT]: { commit: "1247e32a5", blob: "8d3195d860fa2cd363da0ec5dd02b24c0f82e367" }, ...TYPED_TESTKIT },
    host: { file: "apps/backend/src/voice/live-entry.test.ts", blob: "0766b2673c6947747e81f7896d9e2390a73d88e7" },
    knownHostDefects: [],
  },
  {
    name: "cb339f209",
    commit: "cb339f209",
    context: false,
    unshare: false,
    strict: true,
    testkits: { [ENTRY_TESTKIT]: { commit: "cb339f209", blob: "fc35f510e138c7866c126b56b84a62eb1ceee3b1" }, ...TYPED_TESTKIT },
    host: { file: "apps/backend/src/voice/live-entry.test.ts", blob: "3386d847d44f6ac4cbc79fe5f0a89ff08964fe94" },
    knownHostDefects: [],
  },
];
let oracle;
let blobOfHostTest;
// The v2 pair: 0a535c8b0's and fc93067a5's own contracts do not know microphoneSuspended, so their typed schemas come from 54b3cfb70 (no packages/contracts file changed between them).
// Another backend revision keeps its own contracts.
const contractsRevision = option("--contracts") || (handoff && ["0a535c8b0", "fc93067a5"].includes(revision) ? "54b3cfb70" : undefined);
// The shared entry fc93067a5 pins. If the revision under test is that commit, its fixture must be these exact bytes (hashed raw, never through a text conversion).
const HANDSHAKE_PIN = { commit: "fc93067a5", file: "apps/backend/src/voice/live-handshake.fixture.json", sha256: "BE00D743CE8ED286396041EEF49495A57F0CB58A6BA8423EBFD79D44084DD696" };
const git = (...args) => spawnSync("git", args, { cwd: windows, encoding: "utf8" });
const common = git("rev-parse", "--path-format=absolute", "--git-common-dir").stdout.trim();
const mainCheckout = dirname(common);
const modules = process.env.JARVIS_NODE_MODULES || join(mainCheckout, "node_modules");
if (!existsSync(join(modules, "vitest"))) throw new Error(`No installed dependencies at ${modules}; set JARVIS_NODE_MODULES.`);
const electron = noChromium ? undefined : [process.env.LIVE_WEBRTC_ELECTRON, join(windows, "node_modules", "electron", "dist", "electron.exe"), join(mainCheckout, "apps", "windows", "node_modules", "electron", "dist", "electron.exe")]
  .find(path => path && existsSync(path));
if (!noChromium && !electron) throw new Error("No installed Electron; set LIVE_WEBRTC_ELECTRON.");
const sha = git("rev-parse", "--verify", `${revision}^{commit}`);
if (sha.status !== 0) throw new Error(`Backend revision ${revision} is not in this repository.`);
if (client) {
  const blob = (rev, file) => { const found = git("rev-parse", "--verify", `${rev}:${file}`); return found.status === 0 ? found.stdout.trim() : `missing at ${rev}`; };
  const refused = [];
  // The oracle named by the revision's own commit is judged first, so two hosts that share their testkits (1247e32a5 and b871710ab) are never mistaken for one another.
  const named = oracles.filter(candidate => sha.stdout.trim().startsWith(candidate.commit));
  // Then the one whose own host test the revision carries: hosts that share their testkits can differ in what they advertise.
  const sameHost = oracles.filter(candidate => !named.includes(candidate) && blob(revision, candidate.host.file) === candidate.host.blob);
  for (const candidate of [...named, ...sameHost, ...oracles.filter(other => !named.includes(other) && !sameHost.includes(other))]) {
    const mismatches = Object.entries(candidate.testkits).flatMap(([file, { commit, blob: pinned }]) => {
      const atOracle = blob(commit, file);
      const atHost = blob(revision, file);
      return atOracle !== pinned || atHost !== pinned ? [`${file} is ${atOracle} at ${commit} and ${atHost} at ${revision}, not the pinned ${pinned}`] : [];
    });
    if (mismatches.length === 0) { oracle = candidate; break; }
    refused.push(`oracle ${candidate.name}: ${mismatches.join("; ")}`);
  }
  if (!oracle) throw new Error(`No pinned oracle matches ${revision}.\n${refused.join("\n")}`);
  const hostBlob = blob(revision, oracle.host.file);
  if (sha.stdout.trim().startsWith(oracle.commit) && hostBlob !== oracle.host.blob) throw new Error(`${oracle.host.file} at ${revision} is ${hostBlob}, not the pinned ${oracle.host.blob}.`);
  blobOfHostTest = hostBlob;
  console.log(`oracle ${oracle.name}: testkits identical at their pinned commits and ${revision}; host ${oracle.host.file} blob ${hostBlob}${hostBlob === oracle.host.blob ? " (pinned)" : " (NOT the pinned host revision: the harness cut is unverified)"}; the host's entry frame ${oracle.shares ? "advertises shares (camera, screen), so the video tests run; it " : "does not advertise shares, so the client must declare no video; it "}${oracle.context && oracle.unshare ? "advertises windowsContext and windowsUnshare, so the shared-tab tests run" : oracle.context ? `advertises windowsContext but not windowsUnshare, so a shared tab cannot be taken back and no tab is named${oracle.shares ? " (a video share grants none)" : " and the client must send nothing new"}` : "does not advertise windowsContext, so the client must send nothing new"}${oracle.strict ? "; it ends a call that carries a key it does not know" : ""}${oracle.briefing ? "; it takes a Home briefing on the first offer and says so (homeBriefingVersion: 1) when it can read Home, so the briefing tests run" : "; it knows no Home briefing, so the client must send none"}`);
}
if (sha.stdout.trim().startsWith(HANDSHAKE_PIN.commit)) {
  const pinned = spawnSync("git", ["show", `${HANDSHAKE_PIN.commit}:${HANDSHAKE_PIN.file}`], { cwd: windows, maxBuffer: 64 * 1024 * 1024 });
  const actual = pinned.status === 0 ? createHash("sha256").update(pinned.stdout).digest("hex").toUpperCase() : "unreadable";
  if (actual !== HANDSHAKE_PIN.sha256) throw new Error(`${HANDSHAKE_PIN.file} at ${HANDSHAKE_PIN.commit} hashes to ${actual}, not the pinned ${HANDSHAKE_PIN.sha256}.`);
  console.log(`pinned ${HANDSHAKE_PIN.file} verified, SHA-256 ${actual}`);
}
const contractsSha = contractsRevision ? git("rev-parse", "--verify", `${contractsRevision}^{commit}`) : undefined;
if (contractsSha && contractsSha.status !== 0) throw new Error(`Contracts revision ${contractsRevision} is not in this repository.`);

const root = mkdtempSync(join(tmpdir(), "jarvis-live-webrtc-"));
const links = [];
const link = (target, path) => { symlinkSync(target, path, "junction"); links.push(path); };
let code = 1;
try {
  const archive = spawnSync("git", ["archive", "--format=tar", `--output=${join(root, "backend.tar")}`, revision, "apps/backend", "packages/contracts", "package.json", "tsconfig.base.json", "agents"], { cwd: resolve(windows, "..", "..") });
  if (archive.status !== 0) throw new Error(String(archive.stderr));
  const untar = spawnSync("tar", ["-xf", "backend.tar"], { cwd: root });
  if (untar.status !== 0) throw new Error(String(untar.stderr));
  if (contractsRevision) {
    // Replace the contracts folder as a whole, so the export never mixes two revisions of the package.
    rmSync(join(root, "packages", "contracts"), { recursive: true, force: true });
    const contracts = spawnSync("git", ["archive", "--format=tar", `--output=${join(root, "contracts.tar")}`, contractsRevision, "packages/contracts"], { cwd: resolve(windows, "..", "..") });
    if (contracts.status !== 0) throw new Error(String(contracts.stderr));
    const unpack = spawnSync("tar", ["-xf", "contracts.tar"], { cwd: root });
    if (unpack.status !== 0) throw new Error(String(unpack.stderr));
  }
  mkdirSync(join(root, "node_modules", "@jarvis"), { recursive: true });
  for (const name of readdirSync(modules)) {
    if (name === "@jarvis" || !statSync(join(modules, name)).isDirectory()) continue;
    link(join(modules, name), join(root, "node_modules", name));
  }
  link(join(root, "packages", "contracts"), join(root, "node_modules", "@jarvis", "contracts"));
  link(modules, join(root, "packages", "contracts", "node_modules"));
  const voice = join(root, "apps", "backend", "src", "voice");
  if (!client) copyFileSync(join(windows, "scripts", "live-webrtc", "live-webrtc-support.ts"), join(voice, "live-webrtc-support.ts"));
  if (!typed && !client) copyFileSync(join(windows, "scripts", "live-webrtc", "live-webrtc-windows.fixture.ts"), join(voice, "live-webrtc-windows.test.ts"));
  if (client) {
    // The Windows client modules come from this checkout. The host's own harness is cut out of the host's own test, never rewritten here.
    const into = join(root, "apps", "windows");
    mkdirSync(join(into, "scripts", "live-webrtc"), { recursive: true });
    cpSync(join(windows, "electron"), join(into, "electron"), { recursive: true });
    cpSync(join(windows, "shared"), join(into, "shared"), { recursive: true });
    copyFileSync(join(windows, "scripts", "live-webrtc", "live-typed-path.mjs"), join(into, "scripts", "live-webrtc", "live-typed-path.mjs"));
    const host = readFileSync(join(voice, "live-entry.test.ts"), "utf8");
    const cut = host.search(/^describe\(/mu);
    if (cut < 0 || !host.includes("async function startHarness(") || !host.includes("async function enter(")) throw new Error("live-entry.test.ts no longer has the harness shape the client check cuts out.");
    // Named *.test.ts because it is test code cut out of a test file: the host's own "imported by nothing in production code" guard skips test files, and the cut harness imports live-entry.
    writeFileSync(join(voice, "live-entry-harness.test.ts"), `${host.slice(0, cut)}\nexport { startHarness, enter, closed, offerSdp, quiet, types, typedId, windowsToken, iphoneToken, ownerId, cleanups, manualClock, TYPED };\nexport type { Harness };\n`);
    copyFileSync(join(windows, "scripts", "live-webrtc", "live-client-windows.fixture.ts"), join(voice, "live-client-windows.test.ts"));
  }
  if (typed) {
    // The real Windows transport and wire module come from this checkout; live-typed-path.mjs keeps its relative imports (../../electron, ../../shared).
    const into = join(root, "apps", "windows");
    mkdirSync(join(into, "scripts", "live-webrtc"), { recursive: true });
    cpSync(join(windows, "electron"), join(into, "electron"), { recursive: true });
    cpSync(join(windows, "shared"), join(into, "shared"), { recursive: true });
    copyFileSync(join(windows, "scripts", "live-webrtc", "live-typed-path.mjs"), join(into, "scripts", "live-webrtc", "live-typed-path.mjs"));
    // The device adapter core is plain script text; the handoff fixture runs it in a Node vm (no DOM, no RTC).
    copyFileSync(join(windows, "scripts", "live-webrtc", "live-device-adapter.js"), join(into, "scripts", "live-webrtc", "live-device-adapter.js"));
    if (!offline) copyFileSync(join(windows, "scripts", "live-webrtc", "live-typed-windows.fixture.ts"), join(voice, "live-typed-windows.test.ts"));
  }
  if (handoff) copyFileSync(join(windows, "scripts", "live-webrtc", "live-handoff-windows.fixture.ts"), join(voice, "live-handoff-windows.test.ts"));
  console.log(`backend ${sha.stdout.trim()} (${revision}), contracts ${contractsSha ? `${contractsSha.stdout.trim()} (${contractsRevision})` : "from the backend revision"}, Windows ${git("rev-parse", "HEAD").stdout.trim()}, ${noChromium ? `no Chromium (${client ? "client" : "offline"})` : `Electron ${electron}`}`);
  // A host that takes a moved origin says so in its own source; no oracle records it, so it is read from the revision under test.
  const follows = client && readFileSync(join(voice, "live-entry.ts"), "utf8").includes("windowsContextUpdates");
  const vitest = (file, capture = false) => {
    const run = spawnSync(process.execPath, [join(modules, "vitest", "vitest.mjs"), "run", "--reporter=verbose", ...(grep ? ["-t", grep] : []), file], {
      cwd: join(root, "apps", "backend"),
      ...(capture ? { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 } : { stdio: "inherit" }),
      env: noChromium
        ? { ...process.env, LIVE_WEBRTC_CHROMIUM: "0", LIVE_CLIENT_LOOKUPS: client ? "1" : "0", LIVE_CLIENT_CONTEXT: client && oracle?.context ? "1" : "0", LIVE_CLIENT_UNSHARE: client && oracle?.unshare ? "1" : "0", LIVE_CLIENT_SHARES: client && oracle?.shares ? "1" : "0", LIVE_CLIENT_STRICT: client && oracle?.strict ? "1" : "0", LIVE_CLIENT_RESERVE: client && oracle?.reserve ? "1" : "0", LIVE_CLIENT_BRIEFING: client && oracle?.briefing ? "1" : "0", LIVE_CLIENT_FOLLOW: follows ? "1" : "0", LIVE_CLIENT_HELD: client && oracle?.held ? "1" : "0" }
        : { ...process.env, LIVE_WEBRTC_ELECTRON: electron, LIVE_WEBRTC_HOST: join(windows, "scripts", "live-webrtc", "peer-host.cjs") },
    });
    if (capture) { process.stdout.write(run.stdout ?? ""); process.stderr.write(run.stderr ?? ""); }
    return { status: run.status ?? 1, out: `${run.stdout ?? ""}` };
  };
  // The pinned broker's own tests first, unmodified: they prove the broker under test is the one the revision shipped.
  const present = file => existsSync(join(voice, file));
  const files = (client
    ? ["live-entry.test.ts", ...["live-webrtc.test.ts", "live-typed-input.test.ts", "live-typed-outbound.test.ts"].filter(present), "live-client-windows.test.ts"]
    : offline
    ? ["live-trial-config.test.ts", "live-foundry-trial.test.ts", "live-webrtc.test.ts", "live-handshake.test.ts", "live-typed-input.test.ts", "live-typed-outbound.test.ts", "live-handoff-windows.test.ts"].filter(present)
    : handoff
      ? [...(trial ? ["live-trial-config.test.ts", "live-foundry-trial.test.ts"] : []), "live-webrtc.test.ts", ...["live-handshake.test.ts"].filter(present), "live-typed-input.test.ts", "live-typed-outbound.test.ts", "live-typed-windows.test.ts", "live-handoff-windows.test.ts"]
      : ["live-webrtc.test.ts", typed ? "live-typed-windows.test.ts" : "live-webrtc-windows.test.ts"]).filter(file => !only || file.includes(only));
  code = 0;
  for (const file of files) {
    if (client && file === "live-entry.test.ts") {
      // The host's own test, unmodified. A failure listed as a known host defect of the pinned oracle is reported (HOST BASELINE) and any other failure stops the run.
      const { status, out } = vitest(`src/voice/${file}`, true);
      const failed = out.split(/\r?\n/u).filter(line => /^\s*×\s+src\/voice\/live-entry\.test\.ts >/u.test(line));
      const unknown = failed.filter(line => !oracle.knownHostDefects.some(known => line.includes(known)));
      if (status !== 0 && (failed.length === 0 || unknown.length > 0 || blobOfHostTest !== oracle.host.blob)) { code = status || 1; break; }
      if (failed.length) console.warn(`\nHOST BASELINE: ${failed.length} failure(s) in the host's own unmodified ${file} at ${oracle.commit}, none of them in the Windows client: ${oracle.knownHostDefects.join(" | ")}\n`);
      continue;
    }
    code = vitest(`src/voice/${file}`).status;
    if (code) break;
  }
} finally {
  // Junctions first, so nothing is ever deleted through them. Electron's helper processes can outlive the host for a moment while they still hold
  // their working folder, so the removal is retried.
  for (const path of links.reverse()) { try { rmdirSync(path); } catch {} }
  try { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 }); }
  catch (error) { console.warn(`Could not remove ${root}: ${error.code ?? error}`); }
}
process.exit(code);
