// PROTOTYPE, not production: the typed-text path of one Live call on Windows. Run only by scripts/check-live-webrtc.mjs --typed, through
// live-typed-windows.fixture.ts, and never imported by the app.
//
// REAL (reused unmodified, never copied): `createVoiceTransport` from electron/voice-transport.mjs, the main-process transport that owns the
// authenticated Voice socket, the receipt wait, the one-message-at-a-time rule and the "never sent again on another connection" rule, and the
// wire module shared/voice-text-wire.mjs.
//
// NOT SUPPORTED BY ANY HOST TODAY (this file is the prototype of it): `createLiveVoiceHost` binds one such transport to one Live call,
// `{jarvisSessionId, grantId, epoch}`. No production code does that. Today `/voice` opens a Realtime session, and the pinned broker takes no
// typed user text into a Live session before 0a535c8b0 (from there the host module's answered path does, on the host's side, not through this
// file). The binding lives here, on the device, and never on the wire: the typed frame stays exactly
// `{type, clientMessageId, text}`.
//
// A MIRROR, not the React hook: `createTypedComposer` repeats the draft rules of src/chat/usePreviewChat.ts (sendVoice, voiceTextTaken,
// lateVoiceText and the History effect) so the check can run them offline. It adds what the hook cannot know: a receipt only counts in
// the binding the message was sent under, a message in doubt is never sent again under its own id after the binding changed, and Dan can say a
// message is not there (`confirmNotSaved`). It is STRICTER than the hook about History (0a535c8b0, assumption T6): a message in doubt is settled
// only by authoritative CORRELATED evidence, a user row that carries the very `clientMessageId` and the same text. A missing History page and
// matching words alone leave it in doubt, with the draft, the id and any newer edit untouched and nothing sent again. No History row carries
// a `clientMessageId` today: that correlation is a PENDING shared-storage receipt, simulated by live-handoff-windows.fixture.ts. The hook itself
// still settles by identical words and time (src/chat/usePreviewChat.ts, the History effect): a gap this mirror does not hide.
//
// One socket per Live CALL (used by live-handoff-windows.fixture.ts): the socket survives a new media epoch or a new grant of the same session. The
// host announces it with a repeated `jarvis.voice.input_text.ready` on that socket (39b2d4634, assumption T4; the typed handshake is unchanged
// through fc93067a5). The Live connect and resume `ready` of fc93067a5 carries `jarvisSessionId`, `grantId` and `epoch`, but that is the
// device's media handshake, a different channel: the typed socket's ready stays without a grant, so the host's authority, not the typed wire,
// says which grant is live. Only then does this
// module rebind the call to the epoch and grant the host knows. A message still waiting for its receipt under the old binding is given up as
// "in doubt" at that moment: it may have been saved, so it is never sent again and a receipt that arrives later is stale. Task 2's per-epoch `openCall` still works.
//
// One explicit trial (used by live-handoff-windows.fixture.ts against 63fc90258, `--trial`): `createLiveTrialControls` puts the shared Voice
// controls (start, stop, sendText, as useDesktopVoice has them) in front of both calls. Voice starts Realtime unless Dan armed ONE Live call; the
// arm is spent by that start. The authenticated host's entry (grant, broker, handshake inputs) sits behind `entry`, which this file does not know.
import { createVoiceTransport } from '../../electron/voice-transport.mjs';
import { inputTextReadyType, lateReceiptType, maxText, refusals, rejectionText, unconfirmedNotice } from '../../shared/voice-text-wire.mjs';

export const sameBinding = (a, b) => !!a && !!b && a.jarvisSessionId === b.jarvisSessionId && a.grantId === b.grantId && a.epoch === b.epoch;
const ABANDONED = Symbol('abandoned');

/**
 * @param {object} options
 * @param {string} [options.origin]
 * @param {() => Promise<{token: string}>} options.owner
 * @param {(url: string, protocols: string[], headers: Record<string, string>, binding: object) => object} options.connect
 *   The fourth argument is the binding of the call. It is for the test's own record of which call a socket serves and is never sent.
 * @param {() => {jarvisSessionId: string, grantId: string, epoch: number, live: boolean}} options.authority
 *   What the host knows about the Live call it minted a grant for (the broker snapshot gives session, epoch and phase, but not the grant).
 * @param {number} [options.receiptWait]
 */
export function createLiveVoiceHost({ origin = 'https://jarvis.test', owner, connect, authority, receiptWait }) {
  let call;
  const listeners = new Set();
  const log = { opened: [], ended: [] };
  const refused = message => ({ status: 'refused', message });
  const current = run => {
    const known = authority();
    return known.live === true && sameBinding(run.binding, known);
  };

  function handle(run, event) {
    if (event.type === 'jarvis.session.ready') { run.ready = true; run.text = false; }
    else if (event.type === inputTextReadyType) { run.text = true; run.maxChars = event.maxChars; run.interrupts = event.interruptResponse === true; rebind(run); }
    else if (event.type === 'reconnecting') { run.ready = false; run.text = false; run.reconnected = true; }
    for (const listener of listeners) listener({ ...event, binding: run.binding });
    // The transport ended the call itself (a server end, a refused authorization, no more reconnects).
    if (event.type === 'ended' || event.type === 'failed') endCall(event.type);
  }

  // The host said ready again on this call's socket and the Live call is now at a newer epoch, or under another grant, of the same session: the socket serves that call.
  function rebind(run) {
    const known = authority();
    if (known.live !== true || known.jarvisSessionId !== run.binding.jarvisSessionId) return;
    if (!(known.epoch > run.binding.epoch) && known.grantId === run.binding.grantId) return;
    run.binding = { jarvisSessionId: known.jarvisSessionId, grantId: known.grantId, epoch: known.epoch };
    const abandon = run.abandon;
    run.abandon = undefined;
    if (abandon) abandon();
  }

  function endCall(reason) {
    const run = call;
    if (!run) return;
    call = undefined;
    log.ended.push({ binding: run.binding, reason });
    run.transport.reset();
  }

  /** Opens the typed path of this Live call: one transport, one binding. A binding the host does not know is refused before any socket. */
  async function openCall(binding) {
    if (!current({ binding }) ) throw new Error(refusals.changed);
    endCall('replaced');
    const run = { binding: { ...binding }, ready: false, text: false, interrupts: false, maxChars: 0, reconnected: false };
    run.transport = createVoiceTransport({
      origin, owner, receiptWait,
      diagnostics: { onRecord() {} },
      connect: (url, protocols, headers) => connect(url, protocols, headers, run.binding),
      emit: event => { if (call === run) handle(run, event); },
    });
    call = run;
    log.opened.push({ ...run.binding });
    await run.transport.start({ lease: 'prototype' });
    return run.binding;
  }

  /** Same results as useDesktopVoice.sendText, plus the binding the message went out under, which a receipt must match. */
  async function sendText(clientMessageId, text) {
    const run = call;
    if (!run) return refused(refusals.idle);
    // The Live call moved on (a new epoch, another grant, an ended or revoked call) and this transport was not rebound yet.
    if (!current(run)) return refused(refusals.changed);
    if (!run.ready) return refused(run.reconnected ? refusals.reconnecting : refusals.connecting);
    if (!run.text) return refused(refusals.waiting);
    const sentUnder = run.binding;
    try {
      const sending = run.transport.sendText(clientMessageId, text);
      // The transport keeps waiting for its receipt (a late one still settles it silently); the device stops waiting when the binding moves on.
      sending.catch(() => undefined);
      const rebound = new Promise(resolve => { run.abandon = () => resolve(ABANDONED); });
      const result = await Promise.race([sending, rebound]);
      if (call !== run) return { status: 'unconfirmed', stale: true, binding: sentUnder };
      if (result === ABANDONED) return { status: 'unconfirmed', stale: true, binding: sentUnder };
      return { ...result, binding: sentUnder };
    } catch (error) {
      return call === run ? refused(error instanceof Error ? error.message : refusals.connecting) : { status: 'refused', stale: true, message: refusals.changed };
    } finally {
      run.abandon = undefined;
    }
  }

  return {
    openCall, endCall, sendText, log,
    binding: () => call?.binding,
    state: () => call ? { ready: call.ready, text: call.text, interrupts: call.interrupts, maxChars: call.maxChars, reconnected: call.reconnected } : undefined,
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
  };
}

export function createTypedComposer({ host, history = () => [], now = Date.now, newId = () => crypto.randomUUID() }) {
  let draft = '';
  let held;
  let error = '';
  let sendState = null;
  let busy = false;
  const persisted = [];

  // The server took the message: the draft goes only if it is still that text, so a later edit is kept.
  function taken(text, by, messageId) {
    held = undefined; sendState = null; error = '';
    persisted.push({ text, by, ...(messageId ? { messageId } : {}) });
    if (draft === text) draft = '';
  }

  host.subscribe(event => {
    if (event.type !== lateReceiptType) return;
    // A receipt is the answer of the binding the message was sent under, and of that one only.
    if (!held || held.id !== event.clientMessageId || !sameBinding(held.binding, event.binding)) return;
    if (event.status === 'accepted') taken(held.text, 'receipt', event.messageId);
    else { held = undefined; sendState = null; error = rejectionText(event.reason); }
  });

  async function send() {
    if (busy) return { status: 'busy' };
    const text = draft;
    const previous = held;
    if (!text.trim() || text.length > maxText) { error = refusals.invalid; return { status: 'refused', message: refusals.invalid }; }
    const binding = host.binding();
    // The same text again after an unconfirmed send reuses its id on the same connection, so the server answers with the original receipt.
    // After the connection or the binding was lost the outcome is unknown, and that id is never used again.
    const id = previous && !previous.lost && previous.text === text && sameBinding(previous.binding, binding) ? previous.id : newId();
    busy = true; error = ''; sendState = 'sending';
    try {
      const result = await host.sendText(id, text);
      if (result.stale) {
        // The binding changed while the message waited: it may have been saved, so the doubt stays.
        held = result.status === 'unconfirmed' ? { id, text, at: now(), binding: result.binding, lost: true } : held;
        sendState = held ? 'unconfirmed' : null;
        error = result.status === 'unconfirmed' ? unconfirmedNotice : result.message ?? refusals.changed;
      } else if (result.status === 'accepted') taken(text, 'receipt', result.messageId);
      else if (result.status === 'rejected') { held = undefined; sendState = null; error = rejectionText(result.reason); }
      else if (result.status === 'unconfirmed') { held = { id, text, at: now(), binding: result.binding }; sendState = 'unconfirmed'; error = unconfirmedNotice; }
      else {
        // Nothing was sent. A held message sent on a connection that is gone stays unknown; only the next deliberate press sends the text, under a new id.
        if (previous && result.message === refusals.unknown) held = { ...previous, lost: true };
        sendState = held ? 'unconfirmed' : null;
        error = result.message ?? refusals.connecting;
      }
      return result;
    } finally { busy = false; }
  }

  /**
   * History settles an unconfirmed message only with authoritative correlated evidence: a user row that carries this message's own
   * `clientMessageId` and the same text, found exactly once. It proves a save, never that the Live model heard it. Everything else leaves
   * the doubt, the id, the draft and any newer edit exactly where they are and sends nothing:
   *   'history_unavailable' no History page (missing or failed), 'not_found' nothing from Dan yet, 'words_only' identical words with no
   *   correlation (another message, or a row that carries no id: History has none today), 'conflict' this id with other text, 'ambiguous' two rows for this id.
   */
  function reconcileResult() {
    if (!held) return 'nothing_to_reconcile';
    let page;
    try { page = history(); } catch { return 'history_unavailable'; }
    if (!Array.isArray(page)) return 'history_unavailable';
    const mine = page.filter(message => message.role === 'user');
    const correlated = mine.filter(message => typeof message.clientMessageId === 'string' && message.clientMessageId.toLowerCase() === held.id.toLowerCase());
    if (correlated.length > 1) return 'ambiguous';
    if (correlated.length === 1) {
      if (correlated[0].text.trim() !== held.text.trim()) return 'conflict';
      taken(held.text, 'history', correlated[0].messageId);
      return 'saved';
    }
    return mine.some(message => message.text.trim() === held.text.trim() && message.at >= held.at - 5000) ? 'words_only' : 'not_found';
  }

  /** Dan says the message in doubt is not there. He accepts the risk of a duplicate; the text goes back to the draft and the next press uses a new id. */
  function confirmNotSaved() {
    if (!held) return false;
    held = undefined; sendState = null; error = '';
    return true;
  }

  return {
    edit: text => { draft = text; },
    send, reconcile: () => reconcileResult() === 'saved', reconcileResult, confirmNotSaved,
    // The call ended: the doubt goes with it, as in the Windows hook; the draft stays.
    callEnded: () => { held = undefined; sendState = null; },
    state: () => ({ draft, held: held && { ...held }, error, sendState, persisted: persisted.map(item => ({ ...item })) }),
  };
}

/**
 * The shared Voice controls of Windows (`useDesktopVoice`: start, stop, sendText) with one explicit trial of Live in front of them. There is no
 * separate Chat, no second conversation and no new default: Voice starts Realtime unless Dan armed ONE Live call, and that arm is spent by the next
 * start, never kept and never read from a setting. One End control ends whichever call is running.
 *
 * @param {object} options
 * @param {{start(): Promise<unknown>, stop(): Promise<unknown>, sendText(id: string, text: string): Promise<object>}} options.realtime
 *   Today's Voice (Realtime). Untouched unless Dan starts it, or the broker says Live is unavailable and answers "with the existing Realtime path".
 * @param {{openCall(binding: object): Promise<object>, endCall(reason: string): void, sendText(id: string, text: string): Promise<object>, binding(): object | undefined, subscribe(listener: (event: object) => void): () => void}} options.voice
 *   The typed path of one Live call (createLiveVoiceHost).
 * @param {{open(): Promise<{status: 'ready', binding: object} | {status: 'fallback' | 'denied', reason: string}>, end(): Promise<unknown>}} options.entry
 *   What the authenticated host provides: `open` asks the broker for the call under the grant it minted and returns the binding the broker owns
 *   (session, grant id, epoch), or fallback or denied; `end` sends the device's stamped hangup for the call. The grant never passes through here.
 * @param {() => void} [options.onEnded] The call is over (End, or the broker or the socket ended it): the typed composer drops its doubt, keeps the draft.
 */
export function createLiveTrialControls({ realtime, voice, entry, onEnded = () => {} }) {
  let armed = false;
  let mode = 'idle';
  let starting;
  let endRequested = false;
  const idle = { status: 'refused', message: refusals.idle };

  voice.subscribe(event => {
    // The call ended by itself (broker end, lost sideband, refused or lost socket): the controls are idle again without an End press.
    if (mode === 'live' && (event.type === 'ended' || event.type === 'failed')) { mode = 'idle'; onEnded(); }
  });

  async function begin() {
    let opened;
    try { opened = await entry.open(); } catch { return { status: 'refused', reason: 'entry_failed' }; }
    if (opened.status === 'fallback') {
      if (endRequested) return { status: 'ended', reason: 'end_requested' };
      mode = 'realtime';
      await realtime.start();
      return { status: 'started', mode: 'realtime', fallback: opened.reason };
    }
    if (opened.status !== 'ready') return { status: 'refused', reason: opened.reason };
    try {
      await voice.openCall(opened.binding);
    } catch {
      await entry.end().catch(() => undefined);
      return { status: 'refused', reason: 'call_changed' };
    }
    mode = 'live';
    if (endRequested) { await stopLive(); return { status: 'ended', mode: 'live' }; }
    return { status: 'started', mode: 'live', binding: { ...opened.binding } };
  }

  async function stopLive() {
    mode = 'idle';
    // The broker's own end: it closes the Live session, or, when the sideband is down, reports the session as an orphan for the host to close.
    const hangup = await entry.end().catch(() => ({ status: 'failed' }));
    voice.endCall('end');
    onEnded();
    return { status: 'ended', mode: 'live', hangup };
  }

  const sendText = (id, text) => mode === 'live' ? voice.sendText(id, text) : mode === 'realtime' ? realtime.sendText(id, text) : Promise.resolve(idle);

  return {
    /** One explicit Live trial for the NEXT start only. Off by default and never persisted. */
    arm: () => { armed = true; },
    disarm: () => { armed = false; },
    armed: () => armed,
    mode: () => mode,
    async start() {
      if (mode !== 'idle') return { status: 'busy', mode };
      const live = armed;
      armed = false;
      if (!live) {
        mode = 'realtime';
        await realtime.start();
        return { status: 'started', mode: 'realtime' };
      }
      mode = 'starting';
      endRequested = false;
      starting = begin().then(result => { if (mode === 'starting') mode = 'idle'; return result; });
      return starting;
    },
    /** The one End: whichever call is running, and also a call that is still being started. A second End does nothing. */
    async stop() {
      if (mode === 'starting') { endRequested = true; await starting; return { status: 'ended', mode: 'starting' }; }
      if (mode === 'realtime') { mode = 'idle'; await realtime.stop(); return { status: 'ended', mode: 'realtime' }; }
      return mode === 'live' ? stopLive() : { status: 'idle' };
    },
    /** Typed text goes to the call that is running and to no other: Live while the Live call lasts, otherwise Realtime. */
    sendText,
    /** What the composer needs from its host: the same three calls, behind the shared controls. */
    composerHost: { sendText, binding: () => voice.binding(), subscribe: voice.subscribe },
    /** The host's report that the broker ended the call (`jarvis.live.session.ended`): same cleanup as an End without a hangup. */
    liveEnded: reason => {
      if (mode !== 'live') return false;
      mode = 'idle';
      voice.endCall(reason);
      onEnded();
      return true;
    },
  };
}
