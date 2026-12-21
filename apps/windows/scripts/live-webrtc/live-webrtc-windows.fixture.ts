// Windows Live WebRTC prototype check. Copied by scripts/check-live-webrtc.mjs into a throwaway export of the backend at a pinned revision
// as src/voice/live-webrtc-windows.test.ts and run with that revision's own Vitest. It never runs from this folder and is not part of any build.
//
// REAL: the pinned broker `createLiveTransport` (unmodified, through its injected ports) and two Chromium RTCPeerConnections per call that
// run in a hidden, offscreen Electron window (scripts/live-webrtc/): genuine SDP offers and answers, transceivers, replaceTrack, close, and
// synthetic audio and video that is counted, timed and measured in the page. SIMULATED: the transport between the two peers (an in-page pipe,
// because Chromium on Windows gathers no 127.0.0.1 candidate and the brief allows no other address), the Foundry session and sideband, the
// provider's speech, the clock deadlines (a fake clock fixes ORDER only) and the tools. Nothing here is a capture of a real Foundry session.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PROPOSED_LIVE_BOUNDS } from './live-webrtc.js';
import { VOICE_TOOL_ASK_JARVIS, VOICE_TOOL_NAVIGATE_JARVIS_UI } from './tool-contract.js';
import { checkAfterEach, eventually, pause, rig, settle, socketsOf, startHost, toolCall, ZERO, type Frame, type Host } from './live-webrtc-support.js';

const TEST_MS = 90_000;
const evidence: Record<string, unknown> = {};

let host: Host;

beforeAll(async () => { host = await startHost(); }, 90_000);
afterAll(async () => {
  console.log(`LIVE_WEBRTC_EVIDENCE ${JSON.stringify(evidence, null, 1)}`);
  await host?.stop();
}, 45_000);
afterEach(() => checkAfterEach(host), 30_000);

describe('Windows Live WebRTC prototype against the pinned broker (offline, hidden)', () => {
  it('runs a hidden, offscreen host with muted audio, no permission and no outside request', async () => {
    const environment = await host.rpc('environment');
    expect(environment).toMatchObject({ hasRtc: true, hasProcessor: true });
    const hidden = await host.rpc('host.hidden');
    expect(hidden).toEqual({ visible: false, focused: false, focusable: false, windows: 1, visibleWindows: 0, audioMuted: true, blockedRequests: 0, deniedPermissions: 0, problems: [] });
    evidence.agent = environment.agent;
  }, TEST_MS);

  it('carries duplex synthetic audio and video between a real Chromium client and a provider peer through the broker', async () => {
    const r = rig(host, { video: ['camera'] });
    const { begin, result, applied, provider, setupMs } = await r.establish();
    expect(begin.facts).toMatchObject({ candidateLines: 0, sections: [{ kind: 'audio', active: true }, { kind: 'video', active: true }, { kind: 'application', active: true }] });
    expect(result).toMatchObject({ status: 'ready', jarvisSessionId: 'js-1', epoch: 1, video: true });
    expect(applied).toMatchObject({ applied: true });
    expect(applied.outbound).toMatchObject([{ type: 'jarvis.live.share', source: 'camera', state: 'started', epoch: 1 }]);
    expect(r.lastResult('jarvis.live.share')).toEqual({ status: 'applied', stoppedCallIds: [] });
    expect(r.marks.map(mark => mark.mark)).toEqual(['connect.received', 'session.created', 'sideband.attached', 'answer.returned']);

    const wanted = { audio: 25, video: 6, ms: 12_000 };
    // The device offers video sendonly (the pinned handshake fixture's direction): only the provider counts video frames, and Foundry sends none.
    const [client, remote] = await Promise.all([host.rpc('client.until', { audio: wanted.audio, video: 0, ms: wanted.ms }), host.rpc('provider.until', { id: provider, ...wanted })]);
    for (const side of [client, remote]) {
      expect(side.audio.in.count).toBeGreaterThanOrEqual(wanted.audio);
      expect(side.audio.out.count).toBeGreaterThan(0);
      // Timing in the page: the first frame after the source was attached, and the longest silence between two frames.
      expect(side.audio.in.firstFrameMs).toBeLessThan(5000);
      expect(side.audio.in.maxGapMs).toBeLessThan(3000);
      // No gathering, no candidate, no ICE: the transport is the in-page pipe and the data channel is never opened or used.
      expect(side).toMatchObject({ signaling: 'stable', ice: 'new', candidates: 0 });
    }
    expect(client.directions).toEqual({ audio: 'sendrecv', video: 'sendonly' });
    expect(remote.directions).toEqual({ audio: 'sendrecv', video: 'recvonly' });
    expect(client.video.out.count).toBeGreaterThan(0);
    expect(client.video.in.count).toBe(0);
    expect(client.video.rendered).toBe(0);
    expect(remote.video.in.count).toBeGreaterThanOrEqual(wanted.video);
    expect(remote.video.out.count).toBe(0);
    expect(remote.video.rendered).toBeGreaterThan(0);
    expect(remote.video.in.firstFrameMs).toBeLessThan(5000);
    expect(client.channel).toMatchObject({ label: 'oai-events', sent: 0 });
    expect(remote.video.in.size).toBe('192x108');

    // The two directions are distinct (the client sends 440 Hz, the provider 880 Hz) and keep running.
    const heardByClient = await host.rpc('client.levels', { ms: 300 });
    const heardByProvider = await host.rpc('provider.levels', { id: provider, ms: 300 });
    expect(Math.abs(heardByClient.hz - 880)).toBeLessThan(60);
    expect(Math.abs(heardByProvider.hz - 440)).toBeLessThan(60);
    expect(heardByClient.arriving.max).toBeGreaterThan(0.1);
    const before = await host.rpc('provider.stats', { id: provider });
    await pause(800);
    const after = await host.rpc('provider.stats', { id: provider });
    expect(after.audio.in.count - before.audio.in.count).toBeGreaterThanOrEqual(10);
    expect(after.video.in.count - before.video.in.count).toBeGreaterThanOrEqual(3);

    expect(JSON.stringify([result.sdpAnswer, begin.sdp])).not.toContain('a=candidate:');
    expect(r.sidebandTypes()).toEqual([]);
    evidence.duplex = {
      setupMs, applyMs: applied.applyMs,
      client: { audioIn: client.audio.in, videoIn: client.video.in, rendered: client.video.rendered },
      provider: { audioIn: remote.audio.in, videoIn: remote.video.in, rendered: remote.video.rendered },
      rateOver800ms: { audio: after.audio.in.count - before.audio.in.count, video: after.video.in.count - before.video.in.count },
      hzHeard: { client: heardByClient.hz, provider: heardByProvider.hz },
    };
  }, TEST_MS);

  it('binds a call to its grant and session: forged frames are refused, an audio-only grant refuses video, a declined video is no share', async () => {
    const r = rig(host, { video: ['camera'] });
    const { begin, result, provider } = await r.establish();
    const link = r.live();
    const own = await r.stamped({ type: 'response.item.create', item: { type: 'function_call_output', call_id: 'c_x', output: '{"ok":true}' } });
    expect(r.transport.fromClient(own)).toEqual({ status: 'rejected', reason: 'not_allowed' });
    expect(r.transport.fromClient(await r.stamped({ type: 'response.cancel' }))).toEqual({ status: 'rejected', reason: 'not_allowed' });
    expect(r.transport.fromClient(await r.stamped({ type: 'session.close' }))).toEqual({ status: 'rejected', reason: 'not_allowed' });
    const real = await r.stamped({ type: 'jarvis.live.stop', target: { kind: 'speech' } });
    expect(r.transport.fromClient({ ...real, jarvisSessionId: 'js-other' })).toEqual({ status: 'rejected', reason: 'session_mismatch' });
    expect(r.transport.fromClient({ ...real, epoch: 9 })).toEqual({ status: 'rejected', reason: 'stale_epoch' });
    expect(r.transport.fromClient({ ...real, epoch: undefined })).toEqual({ status: 'rejected', reason: 'stale_epoch' });
    expect(r.transport.fromClient(real)).toEqual({ status: 'applied', stoppedCallIds: [] });
    expect(link.sent).toEqual([]);
    // The Foundry session id is the broker's alone: it is in no frame, in no result and in no SDP the device sees.
    expect(JSON.stringify([r.toDevice, result, begin.sdp, r.fromDevice])).not.toMatch(/fs-\d+/);
    expect(r.transport.snapshot()).toMatchObject({ jarvisSessionId: 'js-1', epoch: 1, phase: 'live', video: true });
    // The forged frames touched no media: audio still arrives.
    const first = await host.rpc('provider.stats', { id: provider });
    const later = await host.rpc('provider.until', { id: provider, audio: first.audio.in.count + 5, video: 0, ms: 5000 });
    expect(later.audio.in.count).toBeGreaterThanOrEqual(first.audio.in.count + 5);
    await host.rpc('client.cancel');

    // A grant that allows no video refuses a real offer that has a video line before any Foundry call, and no provider peer exists.
    const audioOnly = rig(host, { video: [] });
    const offer = await host.rpc('client.begin', { video: true });
    expect(await audioOnly.transport.connect({ sdp: offer.sdp })).toEqual({ status: 'denied', reason: 'video_not_permitted' });
    expect(audioOnly.creates).toEqual([]);
    expect(audioOnly.links).toEqual([]);
    await host.rpc('client.cancel');

    // Foundry declines video with the line the pinned test writes (port 0): the offer was real, the broker reports no video, the device releases
    // its camera and sends no share.
    const declined = rig(host, { video: ['camera'], answerVideo: 'rejected' });
    const call = await declined.establish();
    expect(call.result).toMatchObject({ status: 'ready', video: false });
    expect(call.applied.outbound).toEqual([]);
    const remote = await host.rpc('provider.stats', { id: call.provider });
    expect(remote.video.in.count).toBe(0);
    expect((await host.rpc('client.stats')).share).toBeNull();
    const forged = await declined.stamped({ type: 'jarvis.live.share', source: 'camera', state: 'started' });
    await declined.send([forged]);
    // The broker refuses it and tells the device to drop it; the device has nothing to drop and still answers with a stop, which is accepted.
    expect(declined.results('jarvis.live.share')[0]).toEqual({ status: 'rejected', reason: 'video_not_negotiated' });
    expect(declined.toDevice.filter(frame => frame.type === 'jarvis.live.share.revoke')).toMatchObject([{ source: 'camera', reason: 'video_not_negotiated' }]);

    // A real Chromium provider that declines video answers `m=video 9` with `a=inactive`, not port 0. The pinned broker reads only the port, so it
    // reports video as negotiated (a gap, reported). The device does not trust that alone: its browser says the line is not sending, so the camera
    // is released and no share is announced.
    const inactive = rig(host, { video: ['camera'], answerVideo: 'inactive' });
    const quiet = await inactive.establish();
    expect(quiet.result).toMatchObject({ status: 'ready', video: true });
    expect(quiet.applied.outbound).toEqual([]);
    expect((await host.rpc('client.stats')).share).toBeNull();
    expect((await host.rpc('provider.stats', { id: quiet.provider })).video.in.count).toBe(0);
    evidence.declinedVideo = { portZeroBrokerVideo: call.result.video, inactiveBrokerVideo: quiet.result.video, deviceSharesOnInactive: false };
  }, TEST_MS);

  it('keeps a typed interruption and a stop-playback on the device: media keeps arriving, nothing goes to Foundry, and work stops only on its own frame', async () => {
    const r = rig(host, { video: ['camera'] });
    const { provider } = await r.establish();
    r.watch('d_watch', 'c_watch');
    r.watch('d_quick', 'c_quick', VOICE_TOOL_NAVIGATE_JARVIS_UI);
    await settle();
    const link = r.live();
    expect(link.sent).toEqual([]);

    // Typed interruption: the text is held on the device, the device's own playback goes quiet, and the only frame is a speech stop.
    const typedText = 'please stop talking now';
    const typed = await host.rpc('client.levels', { ms: 600, act: 'typed', text: typedText });
    expect(typed.outbound).toMatchObject([{ type: 'jarvis.live.stop', target: { kind: 'speech' }, epoch: 1 }]);
    await r.send(typed.outbound);
    expect(r.lastResult('jarvis.live.stop')).toEqual({ status: 'applied', stoppedCallIds: [] });
    expect(typed.arriving.max).toBeGreaterThan(0.1);
    expect(typed.heard.loud).toBe(true);
    expect(typed.arriving.quietMs).toBeNull();
    expect(typed.heard.quietMs).not.toBeNull();
    expect(typed.heard.quietMs).toBeLessThan(500);
    expect(typed.heard.afterQuiet).toBeLessThan(0.02);
    expect(link.sent).toEqual([]);
    expect(r.stopped).toEqual([]);
    expect(r.transport.snapshot().ledger).toMatchObject([{ callId: 'c_watch', outcome: 'running' }, { callId: 'c_quick', outcome: 'running' }]);
    expect(JSON.stringify([r.toDevice, r.fromDevice, link.sent])).not.toContain(typedText);
    const client = await host.rpc('client.stats');
    expect(client.log).toMatchObject({ held: [typedText], suppressions: 1 });
    // The suppressed audio is still being delivered: it is the device's gate that is closed, not the stream.
    const stillArriving = await host.rpc('client.until', { audio: client.audio.in.count + 5, video: 0, ms: 5000 });
    expect(stillArriving.audio.in.count).toBeGreaterThanOrEqual(client.audio.in.count + 5);

    // Playback comes back at once when the device lets it, then the explicit stop-playback does the same as the typed one.
    const resumed = await host.rpc('client.levels', { ms: 300, act: 'resume' });
    expect(resumed.heard.max).toBeGreaterThan(0.1);
    const stop = await host.rpc('client.levels', { ms: 600, act: 'stopPlayback' });
    await r.send(stop.outbound);
    expect(stop.heard.quietMs).toBeLessThan(500);
    expect(stop.heard.afterQuiet).toBeLessThan(0.02);
    expect(stop.arriving.quietMs).toBeNull();
    expect(link.sent).toEqual([]);
    await host.rpc('client.resumePlayback');

    // SIMULATED provider-side stop, labelled as such: the pinned broker has no command that makes Foundry stop talking, so nothing
    // here is sent. The provider stand-in just stops its own tone, to show what the device measures when a provider does stop.
    const silenced = await host.rpc('client.levels', { ms: 600, act: 'providerSpeech', id: provider, on: false });
    expect(silenced.arriving.quietMs).not.toBeNull();
    expect(silenced.heard.quietMs).not.toBeNull();
    expect(link.sent).toEqual([]);

    // Work stops only on its own frame, one watch at a time, and the cancelled answer is the one the broker already sends today.
    const stopWork = await r.stamped({ type: 'jarvis.live.stop', target: { kind: 'work', delegationId: 'd_watch' } });
    await r.send([stopWork]);
    expect(r.lastResult('jarvis.live.stop')).toEqual({ status: 'applied', stoppedCallIds: ['c_watch'] });
    expect(r.stopped).toEqual(['c_watch:ask_jarvis']);
    expect(link.sent).toHaveLength(1);
    expect(JSON.parse(link.sent[0]!.item.output)).toMatchObject({ ok: false, status: 'interrupted_after_dispatch' });
    r.finish('c_watch');
    r.finish('c_quick');
    await settle();
    expect(r.transport.snapshot().ledger).toMatchObject([
      { callId: 'c_watch', outcome: 'stopped', lateResultWithheld: true },
      { callId: 'c_quick', outcome: 'answered', lateResultWithheld: false },
    ]);
    evidence.playbackSuppression = {
      typedSilenceMs: typed.heard.quietMs, stopPlaybackSilenceMs: stop.heard.quietMs,
      providerSilenceHeardMs: silenced.heard.quietMs, resumedPeak: Number(resumed.heard.max.toFixed(3)),
    };
  }, TEST_MS);

  it('drops a late SDP answer after a cancel or a reconnect: the broker never hands one over, and a forced one is refused by the device and by the browser', async () => {
    // Cancel while the Foundry session is still being created.
    const a = rig(host, { video: ['camera'] });
    a.modes.create.push('hold');
    const first = await host.rpc('client.begin', { video: true });
    const pending = a.transport.connect({ sdp: first.sdp });
    await eventually(() => a.heldCreates.length === 1, 'the held create');
    await host.rpc('client.cancel');
    // The device has no way to tell the broker, because a hangup is only accepted for a live call.
    expect(a.transport.fromClient({ type: 'jarvis.live.hangup', jarvisSessionId: 'js-1', epoch: a.transport.snapshot().epoch, requestId: 'r-cancel' })).toEqual({ status: 'rejected', reason: 'not_live' });
    a.clock.advance(PROPOSED_LIVE_BOUNDS.createMs);
    expect(await pending).toEqual({ status: 'fallback', reason: 'create_failed' });
    expect(a.creates[0]!.signal.aborted).toBe(true);
    a.heldCreates[0]!();
    await eventually(() => a.orphans.length === 1, 'the orphaned session');
    await a.settleProviders();
    expect(await host.rpc('provider.state', { id: a.orphans[0] })).toMatchObject({ signaling: 'closed', closed: true });
    const lateFirst = await host.rpc('client.answer', { generation: first.generation, sdp: a.heldAnswers[0], provider: a.orphans[0], jarvisSessionId: 'js-1', epoch: 1, video: true });
    expect(lateFirst).toEqual({ applied: false, reason: 'stale_generation' });
    expect(await host.rpc('client.applyToClosed', { sdp: a.heldAnswers[0] })).toMatchObject({ rejected: true, name: 'InvalidStateError' });
    // Cancel, the late answer and the orphan left nothing behind in the page.
    expect(await host.rpc('reset')).toEqual(ZERO);

    // Reconnect while the first connect is still held: the first is replaced, its late result is an orphan, and its answer reaches nobody.
    const b = rig(host, { video: ['camera'] });
    b.modes.create.push('hold');
    const one = await host.rpc('client.begin', { video: true });
    const first_ = b.transport.connect({ sdp: one.sdp });
    await eventually(() => b.heldCreates.length === 1, 'the first held create');
    const two = await host.rpc('client.begin', { video: true });
    expect(two.generation).toBeGreaterThan(one.generation);
    const second = await b.transport.connect({ sdp: two.sdp });
    expect(second).toMatchObject({ status: 'ready', epoch: 2, video: true });
    if (second.status !== 'ready') throw new Error('not ready');
    expect(b.toDevice.filter(frame => frame.type === 'jarvis.live.session.ended')).toMatchObject([{ epoch: 1, reason: 'replaced', reconnectable: false }]);
    b.heldCreates[0]!();
    expect(await first_).toEqual({ status: 'denied', reason: 'replaced' });
    await eventually(() => b.orphans.length === 1, 'the replaced create orphan');
    await b.settleProviders();
    expect(b.transport.snapshot().orphanSessions).toEqual(b.orphans);
    expect(await host.rpc('provider.state', { id: b.orphans[0] })).toMatchObject({ closed: true });

    // The stale answer is forced to the device anyway: it is dropped, the real answer is applied, and the old epoch's frame is dropped too.
    const stale = await host.rpc('client.answer', { generation: one.generation, sdp: b.heldAnswers[0], provider: b.orphans[0], jarvisSessionId: 'js-1', epoch: 1, video: true });
    expect(stale).toEqual({ applied: false, reason: 'stale_generation' });
    const live = await host.rpc('client.answer', { generation: two.generation, sdp: second.sdpAnswer, provider: b.answers.get(second.sdpAnswer), jarvisSessionId: 'js-1', epoch: 2, video: true });
    expect(live).toMatchObject({ applied: true });
    await b.send(live.outbound);
    const flowing = await host.rpc('client.until', { audio: 10, video: 0, ms: 10_000 });
    expect(flowing.audio.in.count).toBeGreaterThanOrEqual(10);
    expect(flowing.video.in.count).toBe(0);
    const device = await host.rpc('client.stats');
    expect(device.log).toMatchObject({ staleAnswersDropped: 1, staleFramesDropped: [{ type: 'jarvis.live.session.ended', epoch: 1 }] });
    expect(device.generation).toBe(two.generation);
    evidence.lateAnswer = { forcedStaleAnswersDropped: 2, oldEpochFramesDropped: device.log.staleFramesDropped.length, browserRefusal: 'InvalidStateError' };
  }, TEST_MS);

  it('revokes a share while unrelated work and the audio continue, and switches camera to screen without renegotiating', async () => {
    const r = rig(host, { video: ['camera', 'screen'], dependents: { screen: ['d_screen'] } });
    const { provider } = await r.establish();
    const before = await host.rpc('provider.until', { id: provider, audio: 10, video: 4, ms: 10_000 });

    // Video switching: the negotiated line stays, only the track on it changes, and the broker is told with an ordinary share frame.
    const switched = await host.rpc('client.startShare', { source: 'screen' });
    await r.send(switched.outbound);
    expect(r.lastResult('jarvis.live.share')).toEqual({ status: 'applied', stoppedCallIds: [] });
    const onScreen = await host.rpc('provider.until', { id: provider, audio: 0, video: before.video.in.count + 4, ms: 10_000 });
    expect(onScreen.video.in.size).toBe('320x180');
    expect(onScreen.transceivers).toBe(before.transceivers);
    expect(onScreen.signaling).toBe('stable');
    expect(onScreen.switches.filter((entry: { kind: string }) => entry.kind === 'video').length).toBeGreaterThanOrEqual(2);

    r.watch('d_screen', 'c_screen');
    r.watch('d_other', 'c_other', VOICE_TOOL_NAVIGATE_JARVIS_UI);
    await settle();
    const frozenFrom = await host.rpc('provider.stats', { id: provider });
    const start = performance.now();
    r.transport.revokeShare('screen', 'dan_stopped_sharing');
    expect(r.toDevice.filter(frame => frame.type === 'jarvis.live.share.revoke')).toMatchObject([{ source: 'screen', reason: 'dan_stopped_sharing', epoch: 1 }]);
    expect(r.stopped).toEqual(['c_screen:ask_jarvis']);
    await r.pump();
    const revokeMs = Math.round(performance.now() - start);
    expect(r.fromDevice.at(-1)).toMatchObject({ type: 'jarvis.live.share', source: 'screen', state: 'stopped' });
    const stoppedFrame = await host.rpc('provider.stats', { id: provider });
    await pause(700);
    const later = await host.rpc('provider.stats', { id: provider });
    // The shared video froze at the provider the moment the device released it, while the audio went on.
    expect(later.video.in.count).toBe(stoppedFrame.video.in.count);
    expect(later.audio.in.count - stoppedFrame.audio.in.count).toBeGreaterThanOrEqual(10);
    expect(stoppedFrame.video.in.count).toBeGreaterThanOrEqual(frozenFrom.video.in.count);
    expect((await host.rpc('client.stats')).share).toBeNull();
    expect(r.transport.snapshot()).toMatchObject({ phase: 'live' });
    expect(r.transport.snapshot().ledger).toMatchObject([{ callId: 'c_screen', outcome: 'share_ended' }, { callId: 'c_other', outcome: 'running' }]);
    r.finish('c_other');
    await settle();
    expect(r.transport.snapshot().ledger[1]).toMatchObject({ callId: 'c_other', outcome: 'answered', lateResultWithheld: false });
    expect(r.links[0]!.sent.filter(frame => frame.item?.call_id === 'c_other')).toHaveLength(1);
    // The device confirmed in time, so the acknowledgement deadline is gone and the call lives on.
    r.clock.advance(60_000);
    expect(r.transport.snapshot()).toMatchObject({ phase: 'live' });

    // A share started after the revoke is refused and the device is told to drop it again.
    const again = await host.rpc('client.startShare', { source: 'screen' });
    await r.send(again.outbound);
    expect(r.results('jarvis.live.share').filter(result => result.status === 'rejected')).toEqual([{ status: 'rejected', reason: 'video_not_permitted' }]);
    expect(r.fromDevice.at(-1)).toMatchObject({ type: 'jarvis.live.share', source: 'screen', state: 'stopped' });
    expect((await host.rpc('client.stats')).share).toBeNull();
    evidence.revocation = { revokeToStoppedMs: revokeMs, videoFrozenAtProvider: later.video.in.count === stoppedFrame.video.in.count, audioKeptAfterRevoke: later.audio.in.count - stoppedFrame.audio.in.count };
  }, TEST_MS);

  it('ends the call when a device keeps sending after a share revoke, and only after the acknowledgement deadline', async () => {
    const stubborn = rig(host, { video: ['camera'] });
    const call = await stubborn.establish();
    await host.rpc('client.configure', { ignoreRevocations: true });
    const sending = await host.rpc('provider.until', { id: call.provider, audio: 0, video: 4, ms: 10_000 });
    stubborn.transport.revokeShare('camera');
    await stubborn.pump();
    stubborn.clock.advance(PROPOSED_LIVE_BOUNDS.shareAckMs - 1);
    const stillSending = await host.rpc('provider.until', { id: call.provider, audio: 0, video: sending.video.in.count + 3, ms: 10_000 });
    expect(stillSending.video.in.count).toBeGreaterThan(sending.video.in.count);
    expect(stubborn.ended()).toBeUndefined();
    stubborn.clock.advance(1);
    expect(stubborn.ended()).toMatchObject({ reason: 'share_not_released', reconnectable: true, closeSent: true });
    expect(stubborn.links[0]!.types()).toEqual(['session.close']);
    await stubborn.settleProviders();
    expect(await host.rpc('provider.state', { id: call.provider })).toMatchObject({ closed: true });
    // The end reaches the device as an ordinary frame and the device lets go of everything it holds.
    await stubborn.pump();
    expect(stubborn.toDevice.filter(frame => frame.type === 'jarvis.live.session.ended')).toMatchObject([{ reason: 'share_not_released', reconnectable: true }]);
    expect(await host.rpc('resources')).toEqual(ZERO);
  }, TEST_MS);

  it('ignores everything an old epoch does after a reconnect, and tears a call down to nothing on a revoked grant', async () => {
    const r = rig(host, { video: ['camera'] });
    const one = await r.establish();
    r.watch('d_old', 'c_old');
    await settle();
    const first = r.live();

    const two = await r.establish();
    expect(two.result.epoch).toBe(2);
    expect(r.ended()).toMatchObject({ epoch: 1, reason: 'replaced', reconnectable: false });
    expect(first.types()).toEqual(['session.close']);
    // The old epoch's late tool result, late sideband event and late device frame all change nothing.
    r.finish('c_old');
    first.emit(toolCall('d_late', 'c_late', VOICE_TOOL_ASK_JARVIS));
    await settle();
    expect(first.types()).toEqual(['session.close']);
    expect(r.live().sent).toEqual([]);
    expect(r.executed).toEqual(['c_old']);
    expect(r.transport.snapshot().ledger).toMatchObject([{ epoch: 1, callId: 'c_old', outcome: 'session_ended', lateResultWithheld: true }]);
    expect(r.transport.fromClient({ type: 'jarvis.live.stop', jarvisSessionId: 'js-1', epoch: 1, target: { kind: 'all_work' } })).toEqual({ status: 'rejected', reason: 'stale_epoch' });
    expect(r.stopped).toEqual(['c_old:ask_jarvis']);
    // The old epoch's work.started and session.ended reached the new call and were dropped: the new call kept its media.
    const device = await host.rpc('client.until', { audio: 10, video: 0, ms: 10_000 });
    expect(device.audio.in.count).toBeGreaterThanOrEqual(10);
    const log = (await host.rpc('client.stats')).log;
    expect(log.staleFramesDropped).toEqual(expect.arrayContaining([{ type: 'jarvis.live.work.started', epoch: 1 }, { type: 'jarvis.live.session.ended', epoch: 1 }]));
    expect(log.staleFramesDropped.every((frame: { epoch: number }) => frame.epoch === 1)).toBe(true);
    expect(log.received).not.toContain('jarvis.live.session.ended');
    expect(log.received).not.toContain('jarvis.live.work.started');
    expect(await host.rpc('provider.state', { id: one.provider })).toMatchObject({ closed: true });

    // Dan's grant is withdrawn: the broker closes the session, the device tears its call down, and nothing is left running anywhere.
    r.transport.revoke();
    expect(r.lifecycle.filter(event => event.kind === 'ended').at(-1)).toMatchObject({ epoch: 2, reason: 'revoked', reconnectable: false, closeSent: true });
    expect(r.links.at(-1)!.types()).toEqual(['session.close']);
    await r.pump();
    await r.settleProviders();
    expect(await host.rpc('provider.state', { id: two.provider })).toMatchObject({ closed: true });
    expect((await host.rpc('client.stats')).signaling).toBeUndefined();
    expect(await host.rpc('resources')).toEqual(ZERO);
    // A later offer, even a real one, is refused before Foundry hears of it.
    const creates = r.creates.length;
    const offer = await host.rpc('client.begin', { video: false });
    expect(await r.transport.connect({ sdp: offer.sdp })).toEqual({ status: 'denied', reason: 'revoked' });
    expect(r.creates).toHaveLength(creates);
    expect(r.transport.fromClient({ type: 'jarvis.live.stop', jarvisSessionId: 'js-1', epoch: 2, target: { kind: 'all_work' } })).toEqual({ status: 'rejected', reason: 'revoked' });
    await host.rpc('client.cancel');
  }, TEST_MS);

  it('stayed hidden, muted and offline for the whole run, with no UDP socket in any of its processes', async () => {
    const hidden = await host.rpc('host.hidden');
    expect(hidden).toEqual({ visible: false, focused: false, focusable: false, windows: 1, visibleWindows: 0, audioMuted: true, blockedRequests: 0, deniedPermissions: 0, problems: [] });
    const found = socketsOf(await host.rpc('host.processes'));
    expect(found.udp).toEqual([]);
    expect(found.offBox).toEqual([]);
    evidence.hostSockets = found;
    evidence.hidden = hidden;
  }, TEST_MS);
});
