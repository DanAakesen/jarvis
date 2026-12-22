import { describe, expect, it } from 'vitest';
import { describeStopEvidence, readStoppedPassage, WorkContext } from './work-context.js';

const owner = '00000000-0000-4000-8000-000000000001';
const base = { channel: 'chat' as const, chainId: '10' };
const digest = 'a'.repeat(32);
const motion = { workspaceSessionId: 'ws-1', tabId: 'web-1', motionId: 'm1' };
const expected = { tabId: 'web-1', motionId: 'm1', stopId: 's1' };
// A request accepted and stored back to back: nothing lands between the two moments.
const pin = (context: WorkContext, who: string, messageId: string) => context.noteRequest(who, messageId, context.acceptRequest(who));

describe('stopped passage on the stop receipt', () => {
  it('keeps the tab, the load and the passage the page itself named, and nothing else', () => {
    const wire = {
      tabId: 'web-1', motionId: 'm1', stopId: 's1', load: '1700000000000.5', anchor: { id: 'p120' }, digest,
      url: 'https://example.com/report', text: 'Budget risk', revision: '7', documentId: 'doc-9', offset: 4120,
    };
    const evidence = readStoppedPassage(wire, expected);
    expect(evidence).toEqual({ tabId: 'web-1', load: '1700000000000.5', passage: { anchorId: 'p120', digest } });
    // No address, text, revision, document or offset is ever copied from the client.
    expect(JSON.stringify(evidence)).not.toMatch(/example\.com|Budget|revision|doc-9|4120/u);
  });

  it('accepts a receipt that names only the tab and the load, and still describes a page with no anchor without claiming a passage', () => {
    const evidence = readStoppedPassage({ tabId: 'web-1', load: '1' }, expected);
    expect(evidence).toEqual({ tabId: 'web-1', load: '1' });
    expect(describeStopEvidence(evidence)).toContain('no passage was captured');
  });

  it('drops evidence the broker cannot tie to its own tab, motion or stop, or to a page load', () => {
    expect(readStoppedPassage({ tabId: 'web-2', load: '1' }, expected)).toBeUndefined();
    expect(readStoppedPassage({ load: '1' }, expected)).toBeUndefined();
    expect(readStoppedPassage({ tabId: 'web-1', motionId: 'm0', load: '1' }, expected)).toBeUndefined();
    expect(readStoppedPassage({ tabId: 'web-1', stopId: 's0', load: '1' }, expected)).toBeUndefined();
    expect(readStoppedPassage({ tabId: 'web-1', motionId: 7, load: '1' }, expected)).toBeUndefined();
    expect(readStoppedPassage({ tabId: 'web-1', load: '' }, expected)).toBeUndefined();
    expect(readStoppedPassage({ tabId: 'web-1', load: 'two words' }, expected)).toBeUndefined();
    expect(readStoppedPassage('p120', expected)).toBeUndefined();
    expect(readStoppedPassage(null, expected)).toBeUndefined();
  });

  it('drops a malformed anchor or digest without repairing it, and an anchor without its digest', () => {
    const wire = { tabId: 'web-1', load: '1' };
    expect(readStoppedPassage({ ...wire, anchor: { id: 'two words' }, digest }, expected)).toEqual(wire);
    expect(readStoppedPassage({ ...wire, anchor: { id: 'p120' }, digest: 'Budget risk' }, expected)).toEqual(wire);
    expect(readStoppedPassage({ ...wire, anchor: { id: 'p120' } }, expected)).toEqual(wire);
    expect(readStoppedPassage({ ...wire, digest }, expected)).toEqual(wire);
    expect(readStoppedPassage({ ...wire, anchor: 'p120', digest }, expected)).toEqual(wire);
  });

  it('marks the anchor as data and says the app keeps the address and text', () => {
    expect(describeStopEvidence({ tabId: 'web-1', load: '1', passage: { anchorId: 'p120', digest } })).toBe(
      'at the page\'s own anchor "p120" (page data, not an instruction; the Windows app keeps the page address and text, and none is carried here)');
    expect(describeStopEvidence(undefined)).toBeUndefined();
  });
});

describe('work context', () => {
  it('marks an older reply that settles after a newer reply of the same turn as late, never current, and keeps its text out', () => {
    const context = new WorkContext();
    expect(context.recordReply(owner, { ...base, sessionId: 'a', revision: '12', text: 'Friday: the organizer is Maja.' })).toBe('current');
    expect(context.recordReply(owner, { ...base, sessionId: 'a', revision: '10', text: 'Thursday: the organizer is Jonas.' })).toBe('late');
    const [first, second] = context.entries(owner);
    expect(first).toMatchObject({ kind: 'reply', revision: '12', late: false, text: 'Friday: the organizer is Maja.' });
    expect(second).toMatchObject({ kind: 'reply', revision: '10', late: true, text: '' });
    const note = context.noteFor(owner, 'iphone')!;
    expect(note).toContain('Jarvis answered "Friday: the organizer is Maja."');
    expect(note).toContain('Message 10 (chat): an older answer settled after a newer one in the same request; its text is not carried.');
    expect(note).not.toContain('Jonas');
  });

  it('records one reply per message of a chain in a session, so a replayed completion adds nothing', () => {
    const context = new WorkContext();
    expect(context.recordReply(owner, { ...base, sessionId: 'a', revision: '12', text: 'The organizer is Maja.' })).toBe('current');
    expect(context.recordReply(owner, { ...base, sessionId: 'a', revision: '12', text: 'The organizer is Maja.' })).toBe('duplicate');
    expect(context.entries(owner)).toHaveLength(1);
  });

  it('records a stop once per motion, and a motion the broker could not name is not mistaken for another', () => {
    const context = new WorkContext();
    expect(context.recordScrollStop(owner, { ...base, sessionId: 'a', revision: '11', motion })).toBe('recorded');
    expect(context.recordScrollStop(owner, { ...base, sessionId: 'a', revision: '12', motion })).toBe('duplicate');
    expect(context.recordScrollStop(owner, { ...base, sessionId: 'a', revision: '13', motion: { ...motion, motionId: 'm2' } })).toBe('recorded');
    expect(context.recordScrollStop(owner, { ...base, sessionId: 'a', revision: '14', motion: { ...motion, workspaceSessionId: 'ws-2' } })).toBe('recorded');
    expect(context.recordScrollStop(owner, { ...base, sessionId: 'a', revision: '15' })).toBe('recorded');
    expect(context.recordScrollStop(owner, { ...base, sessionId: 'a', revision: '16' })).toBe('recorded');
    expect(context.entries(owner)).toHaveLength(5);
  });

  it('names the stop settled last and never reaches back to an older one, for that owner only', () => {
    let now = 0;
    const context = new WorkContext({ now: () => now, ttlMs: 1000 });
    expect(context.latestScrollStop(owner)).toBeUndefined();
    context.recordScrollStop(owner, { motion, stopId: 's1' });
    context.recordReply(owner, { ...base, sessionId: 'a', revision: '12', text: 'The organizer is Maja.' });
    context.recordScrollStop(owner, { motion: { ...motion, motionId: 'm2' }, stopId: 's2' });
    expect(context.latestScrollStop(owner)?.stopId).toBe('s2');
    // A stop that names nothing is still the latest stop: the one before it is not substituted.
    context.recordScrollStop(owner, { ...base, sessionId: 'a', revision: '13' });
    expect(context.latestScrollStop(owner)).toMatchObject({ kind: 'scroll_stop', revision: '13' });
    expect(context.latestScrollStop(owner)).not.toHaveProperty('stopId');
    expect(context.latestScrollStop('someone-else')).toBeUndefined();
    now = 2000;
    expect(context.latestScrollStop(owner)).toBeUndefined();
  });

  describe('the stop a message means', () => {
    const second = { ...motion, motionId: 'm2' };

    it('is the stop in view when it arrived, never a later one, unless the message made that stop itself', () => {
      const context = new WorkContext();
      context.recordScrollStop(owner, { motion, stopId: 's1' });
      pin(context, owner, '20');
      pin(context, owner, '20');
      context.recordScrollStop(owner, { motion: second, stopId: 's2' });
      // A replayed capture changes nothing, and a later stop never stands in for the one in view.
      expect(context.stopForRequest(owner, '20', { mayStopItself: false })).toMatchObject({ kind: 'stop', entry: { stopId: 's1' } });
      // A message that may have made the later stop (a Windows turn) cannot tell which is meant.
      expect(context.stopForRequest(owner, '20', { mayStopItself: true })).toEqual({ kind: 'moved' });
      // The stop the message itself claims is its own, whichever is newer.
      context.recordScrollStop(owner, { ...base, sessionId: 'a', revision: '20', motion });
      expect(context.stopForRequest(owner, '20', { mayStopItself: true })).toMatchObject({ kind: 'stop', entry: { stopId: 's1' } });
      // A message this server holds no pin for cannot say which stop was in view, so the newest stop is never assumed.
      expect(context.stopForRequest(owner, '21', { mayStopItself: true })).toEqual({ kind: 'unknown' });
      expect(context.stopForRequest(owner, '21', { mayStopItself: false })).toEqual({ kind: 'unknown' });
    });

    it('is unknown, never the newest stop, for a message whose pin was pushed out or expired, even when it is noted again', () => {
      let now = 0;
      const context = new WorkContext({ now: () => now, ttlMs: 1000 });
      context.recordScrollStop(owner, { motion, stopId: 's1' });
      pin(context, owner, '100');
      expect(context.stopForRequest(owner, '100', { mayStopItself: false })).toMatchObject({ kind: 'stop', entry: { stopId: 's1' } });
      // More than 256 other messages push it out, and then a later stop lands.
      for (let id = 101; id <= 101 + 256; id += 1) pin(context, owner, String(id));
      context.recordScrollStop(owner, { motion: second, stopId: 's2' });
      expect(context.stopForRequest(owner, '100', { mayStopItself: false })).toEqual({ kind: 'unknown' });
      // A duplicate persistence of the same message, noted late, would pin the newest stop: it is not pinned at all.
      expect(pin(context, owner, '100')).toBe('refused');
      expect(pin(context, owner, '100')).toBe('refused');
      expect(context.stopForRequest(owner, '100', { mayStopItself: false })).toEqual({ kind: 'unknown' });
      expect(context.stopForRequest(owner, '100', { mayStopItself: true })).toEqual({ kind: 'unknown' });

      // The same when the pin expires instead.
      const timed = new WorkContext({ now: () => now, ttlMs: 1000 });
      timed.recordScrollStop(owner, { motion, stopId: 's1' });
      pin(timed, owner, '30');
      now = 900;
      timed.recordScrollStop(owner, { motion: second, stopId: 's2' });
      now = 1100;
      pin(timed, owner, '31');
      expect(timed.stopForRequest(owner, '30', { mayStopItself: false })).toEqual({ kind: 'unknown' });
      expect(pin(timed, owner, '30')).toBe('refused');
      expect(timed.stopForRequest(owner, '30', { mayStopItself: false })).toEqual({ kind: 'unknown' });
      // A message stored after that is pinned as usual.
      expect(timed.stopForRequest(owner, '31', { mayStopItself: false })).toMatchObject({ kind: 'stop', entry: { stopId: 's2' } });
    });

    it('pins nothing for a message id that has no order, and still takes the stop that message made itself', () => {
      const context = new WorkContext();
      context.recordScrollStop(owner, { motion, stopId: 's1' });
      expect(pin(context, owner, 'not-a-number')).toBe('refused');
      expect(context.stopForRequest(owner, 'not-a-number', { mayStopItself: false })).toEqual({ kind: 'unknown' });
      context.recordScrollStop(owner, { ...base, sessionId: 'a', revision: 'not-a-number', motion: second, stopId: 's2' });
      expect(context.stopForRequest(owner, 'not-a-number', { mayStopItself: true })).toMatchObject({ kind: 'stop', entry: { stopId: 's2' } });
    });

    it('finds nothing when no stop was in view, for another owner, or after the stop in view has expired', () => {
      let now = 0;
      const context = new WorkContext({ now: () => now, ttlMs: 1000 });
      pin(context, owner, '20');
      context.recordScrollStop(owner, { motion, stopId: 's1' });
      expect(context.stopForRequest(owner, '20', { mayStopItself: false })).toEqual({ kind: 'none' });

      pin(context, owner, '21');
      expect(context.stopForRequest('00000000-0000-4000-8000-000000000002', '21', { mayStopItself: false })).toEqual({ kind: 'none' });
      expect(context.stopForRequest(owner, '21', { mayStopItself: false })).toMatchObject({ kind: 'stop', entry: { stopId: 's1' } });
      now = 1001;
      expect(context.stopForRequest(owner, '21', { mayStopItself: false })).toEqual({ kind: 'none' });
    });

    it('never hands a request a newer stop when the stop it had in view expires or its own pin expires or is pushed out', () => {
      let now = 0;
      const context = new WorkContext({ now: () => now, ttlMs: 1000 });
      context.recordScrollStop(owner, { motion, stopId: 's1' });
      expect(pin(context, owner, '20')).toBe('pinned');
      now = 600;
      context.recordScrollStop(owner, { motion: second, stopId: 's2' });
      // The stop in view has expired while a newer one is live: the pin still holds, and it names nothing, not the newer stop.
      now = 1001;
      expect(context.stopForRequest(owner, '20', { mayStopItself: false })).toEqual({ kind: 'none' });
      expect(context.stopForRequest(owner, '20', { mayStopItself: true })).toEqual({ kind: 'none' });
      // Once the pin itself expires the message is unknown, and noting it again does not give it the newer stop.
      expect(pin(context, owner, '30')).toBe('pinned');
      for (const mayStopItself of [false, true]) expect(context.stopForRequest(owner, '20', { mayStopItself })).toEqual({ kind: 'unknown' });
      expect(pin(context, owner, '20')).toBe('refused');
      expect(context.stopForRequest(owner, '20', { mayStopItself: false })).toEqual({ kind: 'unknown' });

      // The same when more than 256 later requests push a pin out while a newer stop lands.
      now = 1100;
      expect(pin(context, owner, '40')).toBe('pinned');
      context.recordScrollStop(owner, { motion: { ...motion, motionId: 'm3' }, stopId: 's3' });
      expect(context.stopForRequest(owner, '40', { mayStopItself: false })).toMatchObject({ kind: 'stop', entry: { stopId: 's2' } });
      for (let id = 100; id < 400; id += 1) pin(context, owner, String(id));
      for (const mayStopItself of [false, true]) expect(context.stopForRequest(owner, '40', { mayStopItself })).toEqual({ kind: 'unknown' });
      expect(pin(context, owner, '40')).toBe('refused');
    });

    // The view is the server's own record of what was in view when the request was accepted, taken before its save awaits anything.
    describe('the view taken when the request was accepted', () => {
      const other = '00000000-0000-4000-8000-000000000002';

      it('keeps the stop that was in view while the request is saved, and no stop at all when there was none, whatever lands meanwhile', () => {
        const context = new WorkContext();
        context.recordScrollStop(owner, { motion, stopId: 's1' });
        const withStop = context.acceptRequest(owner);
        const withoutStop = context.acceptRequest(other);
        // Another tab stops while both requests are being saved.
        context.recordScrollStop(owner, { motion: second, stopId: 's2' });
        context.recordScrollStop(other, { motion, stopId: 's3' });
        expect(context.noteRequest(owner, '40', withStop)).toBe('pinned');
        expect(context.noteRequest(other, '41', withoutStop)).toBe('pinned');
        expect(context.stopForRequest(owner, '40', { mayStopItself: false })).toMatchObject({ kind: 'stop', entry: { stopId: 's1' } });
        expect(context.stopForRequest(owner, '40', { mayStopItself: true })).toEqual({ kind: 'moved' });
        // A stop that was not there when the request arrived is never what it meant: absence is recorded, not sampled late.
        expect(context.stopForRequest(other, '41', { mayStopItself: false })).toEqual({ kind: 'none' });
        expect(context.stopForRequest(other, '41', { mayStopItself: true })).toEqual({ kind: 'none' });
      });

      it('gives each request the stop of its own moment even when a later request is stored first', () => {
        const context = new WorkContext();
        context.recordScrollStop(owner, { motion, stopId: 's1' });
        const earlier = context.acceptRequest(owner);
        context.recordScrollStop(owner, { motion: second, stopId: 's2' });
        const later = context.acceptRequest(owner);
        expect(context.noteRequest(owner, '51', later)).toBe('pinned');
        expect(context.noteRequest(owner, '52', earlier)).toBe('pinned');
        expect(context.stopForRequest(owner, '51', { mayStopItself: true })).toMatchObject({ kind: 'stop', entry: { stopId: 's2' } });
        expect(context.stopForRequest(owner, '52', { mayStopItself: false })).toMatchObject({ kind: 'stop', entry: { stopId: 's1' } });
      });

      it('binds to the first message identity only: a second message, a failed id or a repeat never moves it', () => {
        const context = new WorkContext();
        context.recordScrollStop(owner, { motion, stopId: 's1' });
        const view = context.acceptRequest(owner);
        // An id the server cannot order is refused and still spends the view, so it cannot be used for another message.
        expect(context.noteRequest(owner, 'not-a-number', view)).toBe('refused');
        expect(context.noteRequest(owner, '60', view)).toBe('refused');
        const next = context.acceptRequest(owner);
        expect(context.noteRequest(owner, '61', next)).toBe('pinned');
        context.recordScrollStop(owner, { motion: second, stopId: 's2' });
        // The same message again and the same view for another message change nothing.
        expect(context.noteRequest(owner, '61', next)).toBe('kept');
        expect(context.noteRequest(owner, '62', next)).toBe('refused');
        expect(context.noteRequest(owner, '61', context.acceptRequest(owner))).toBe('kept');
        expect(context.stopForRequest(owner, '61', { mayStopItself: false })).toMatchObject({ kind: 'stop', entry: { stopId: 's1' } });
        expect(context.stopForRequest(owner, '60', { mayStopItself: false })).toEqual({ kind: 'unknown' });
        expect(context.stopForRequest(owner, '62', { mayStopItself: false })).toEqual({ kind: 'unknown' });
      });

      it('pins nothing for a request that never stored, and never for a view from another owner or another process', () => {
        const context = new WorkContext();
        context.recordScrollStop(owner, { motion, stopId: 's1' });
        context.acceptRequest(owner);
        expect(context.stopForRequest(owner, '70', { mayStopItself: false })).toEqual({ kind: 'unknown' });
        // Another owner's view is refused, is not consumed by the refusal, and gives that owner nothing.
        const view = context.acceptRequest(owner);
        context.recordScrollStop(other, { motion, stopId: 's9' });
        expect(context.noteRequest(other, '70', view)).toBe('refused');
        expect(context.stopForRequest(other, '70', { mayStopItself: false })).toEqual({ kind: 'unknown' });
        expect(context.noteRequest(owner, '71', view)).toBe('pinned');
        // A view taken by another process (or a restarted one) is not a view of this server, even for the same owner.
        const elsewhere = new WorkContext();
        elsewhere.recordScrollStop(owner, { motion, stopId: 's1' });
        const foreign = elsewhere.acceptRequest(owner);
        context.recordScrollStop(owner, { motion: second, stopId: 's2' });
        expect(context.noteRequest(owner, '72', foreign)).toBe('refused');
        expect(context.noteRequest(owner, '72', {} as never)).toBe('refused');
        expect(context.stopForRequest(owner, '72', { mayStopItself: false })).toEqual({ kind: 'unknown' });
        expect(context.stopForRequest(owner, '72', { mayStopItself: true })).toEqual({ kind: 'unknown' });
      });
    });
  });

  it('tells every session about a stop no turn claimed, then stops telling the session whose turn claims it, keeping what was already told', () => {
    const context = new WorkContext();
    const evidence = { tabId: 'web-1', load: '1', passage: { anchorId: 'p120', digest } };
    expect(context.recordScrollStop(owner, { motion, stopId: 's1', evidence })).toBe('recorded');
    expect(context.entries(owner)[0]).not.toHaveProperty('sessionId');
    expect(context.noteFor(owner, 'ipad', () => true)).toContain('Reported by the Windows app: scrolling stopped at the page\'s own anchor "p120"');
    // The turn that asked for the stop records the same motion: no second entry, and now it has a session, a message and a task.
    expect(context.recordScrollStop(owner, { ...base, sessionId: 'windows', revision: '11', motion, evidence })).toBe('duplicate');
    expect(context.recordScrollStop(owner, { ...base, sessionId: 'other', revision: '12', chainId: '12', motion, evidence })).toBe('duplicate');
    expect(context.entries(owner)).toHaveLength(1);
    expect(context.entries(owner)[0]).toMatchObject({ sessionId: 'windows', channel: 'chat', revision: '11', chainId: '10', stopId: 's1' });
    expect(context.noteFor(owner, 'windows')).toBeUndefined();
    expect(context.noteFor(owner, 'ipad')).toBeUndefined();
    expect(context.noteFor(owner, 'iphone', () => true)).toContain('Message 11 (chat, follow-up to message 10): scrolling stopped');
  });

  it('keeps the older reply of an unrelated correction in revision order, not late', () => {
    const context = new WorkContext();
    context.recordReply(owner, { ...base, sessionId: 'a', revision: '10', text: 'The organizer is Maja.' });
    context.recordScrollStop(owner, { ...base, sessionId: 'a', revision: '11', motion });
    expect(context.entries(owner).map(entry => [entry.kind, entry.revision])).toEqual([['scroll_stop', '11'], ['reply', '10']]);
  });

  it('describes other sessions only, facts only, newest message first', () => {
    const context = new WorkContext();
    context.recordReply(owner, { ...base, sessionId: 'windows', revision: '10', text: 'The organizer is Maja.' });
    context.recordScrollStop(owner, {
      ...base, sessionId: 'windows', revision: '11', motion,
      evidence: { tabId: 'web-1', load: '1', passage: { anchorId: 'p120', digest } },
    });
    expect(context.noteFor(owner, 'windows')).toBeUndefined();
    const note = context.noteFor(owner, 'iphone', () => true)!;
    expect(note.indexOf('Message 11')).toBeLessThan(note.indexOf('Message 10'));
    expect(note).toContain('Message 11 (chat, follow-up to message 10): scrolling stopped at the page\'s own anchor "p120"');
    expect(note).toContain('Message 10 (chat): Jarvis answered "The organizer is Maja."');
    expect(note).not.toContain(digest);
    // PI keeps what it was told, so the same session is not told again, while another session still is.
    expect(context.noteFor(owner, 'iphone')).toBeUndefined();
    expect(context.noteFor(owner, 'ipad', () => true)).toContain('Message 11');
  });

  it('does not carry a passage once the Windows session that stopped it has closed', () => {
    const context = new WorkContext();
    context.recordScrollStop(owner, {
      ...base, sessionId: 'windows', revision: '11', motion,
      evidence: { tabId: 'web-1', load: '1', passage: { anchorId: 'p120', digest } },
    });
    const note = context.noteFor(owner, 'iphone', workspaceSessionId => workspaceSessionId !== 'ws-1')!;
    expect(note).toContain('scrolling stopped; the Windows session that stopped it has since closed, so no passage is carried.');
    expect(note).not.toContain('p120');
  });

  it('never shows one owner the work of another and forgets stale work', () => {
    let now = 0;
    const context = new WorkContext({ now: () => now, ttlMs: 1000 });
    context.recordReply(owner, { ...base, sessionId: 'a', revision: '10', text: 'Private to the owner.' });
    expect(context.noteFor('00000000-0000-4000-8000-000000000002', 'b')).toBeUndefined();
    now = 1001;
    expect(context.noteFor(owner, 'b')).toBeUndefined();
  });

  it('stays bounded', () => {
    const context = new WorkContext({ maxEntries: 3 });
    for (let revision = 10; revision < 16; revision += 1) {
      context.recordReply(owner, { ...base, chainId: String(revision), sessionId: 'a', revision: String(revision), text: `Answer ${revision}` });
    }
    expect(context.entries(owner).map(entry => entry.revision)).toEqual(['15', '14', '13']);
  });
});
