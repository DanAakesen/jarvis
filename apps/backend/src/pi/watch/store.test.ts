import { request as httpsRequest } from 'node:https';
import { describe, expect, it, vi } from 'vitest';
import { VaultWriteConflictError } from '../../vault/github-client.js';
import { createPiArea } from '../area.js';
import { createMemoryPiStore } from '../store.js';
import { memoryVault } from '../brain/brain.testkit.js';
import { discoverWatchFeed, fetchWatchFeed } from '../../proactive/sources/watch-feed.js';
import { createPicture, picturePath } from './picture.js';
import { withWakeReadEvidence } from '../brain/read-evidence.js';
import type { PiBrainRun } from '../turns.js';
import { createMemoryProactiveStore } from '../../proactive/store.js';
import { arrive, createFakeScorer, memoryQueue } from '../../proactive/events/priority/priority.testkit.js';
import { createPriorityService } from '../../proactive/events/priority/service.js';
import { createMemoryPiSituationStore, createPiSituationService } from '../situation.js';
import type { ProactiveEventInput, QueuedEvent } from '../../proactive/events/types.js';
import { createWatches } from './store.js';

const signal = new AbortController().signal;

function setup(start = '2026-11-16T10:00:00Z') {
  const clock = { t: new Date(start) };
  const now = () => clock.t;
  const vault = memoryVault();
  const store = createMemoryPiStore(now);
  const make = () => createWatches({ area: createPiArea({ vault }), store, now });
  const run = (id = 'r1') => ({ runId: id, sent: [], wrote: [], looked: [] as string[] });
  return { clock, vault, store, watches: make(), make, run, advance: (ms: number) => { clock.t = new Date(clock.t.getTime() + ms); } };
}
const hours = (n: number) => n * 60 * 60_000;

describe('standing watches in the vault', () => {
  it('opens a watch as a note, lists it, and is rebuilt from the vault after a restart', async () => {
    const t = setup();
    const created = await t.watches.create({ title: 'Deploy of main', text: 'Tell me when green.', quote: 'keep me updated', nextLook: new Date(t.clock.t.getTime() + hours(1)) }, signal);
    expect(created.name).toBe('Deploy of main');
    expect(t.vault.files.get('PI/Watches/Deploy of main.md')).toContain('> Dan,');
    const reborn = t.make();
    const listed = await reborn.list(signal);
    expect(listed).toEqual([expect.objectContaining({ name: 'Deploy of main', nextLook: new Date(t.clock.t.getTime() + hours(1)).toISOString(), looksToday: 0, costTodayDkk: 0 })]);
    expect(await reborn.nextDueAt(signal)).toEqual(new Date(t.clock.t.getTime() + hours(1)));
  });

  it('keeps owner corrections across cadence updates and ignores routine looks and deadline changes', async () => {
    const t = setup();
    const queue = memoryQueue();
    const scorer = createFakeScorer();
    const store = createMemoryProactiveStore();
    const service = createPriorityService({
      queue, scorer, policies: store.priorities, spend: store.spend,
      context: s => t.watches.ranking('P0', s),
    });
    const screen = () => service.screen({ now: t.clock.t, limit: 10, signal, budgetDkk: 100, turnsAvailable: async () => true });
    await t.watches.create({ title: 'Build', text: 'Track beta releases' }, signal);
    await arrive(queue, t.clock.t, 'todos', 'item.changed');
    expect(await screen()).toMatchObject({ scoredByModel: 1 });
    await t.watches.update({ name: 'Build', change: 'Track stable releases only' }, signal);
    expect(await screen()).toMatchObject({ scoredByModel: 1 });
    expect(scorer.calls[1]?.context).toContain('Track stable releases only');
    await t.watches.update({ name: 'Build', change: 'Every hour' }, signal);
    expect(await screen()).toMatchObject({ scoredByModel: 1 });
    const updated = scorer.calls[2]!.context;
    expect(updated).toContain('Every hour');
    expect(updated).toContain('Track stable releases only');
    expect(updated.indexOf('Every hour')).toBeLessThan(updated.indexOf('Track stable releases only'));
    await t.watches.look({ name: 'Build', result: 'changed: unrelated', nextLook: new Date(t.clock.t.getTime() + hours(1)) }, t.run(), signal);
    expect(await screen()).toMatchObject({ scoredByModel: 0 });
    expect(scorer.calls).toHaveLength(3);
    expect((await t.make().ranking('P0', signal)).text).toBe(updated);
  });

  it('invalidates ranking on a visible standing watch edit but ignores routine looks and the next deadline', async () => {
    const t = setup();
    await t.watches.create({ title: 'Build', text: 'Check the release' }, signal);
    const ranking = () => t.watches.ranking('P0', signal);
    const before = await ranking();
    await t.watches.look({ name: 'Build', result: 'Still running', nextLook: new Date(t.clock.t.getTime() + hours(1)) }, t.run(), signal);
    expect((await ranking()).fingerprint).toBe(before.fingerprint);
    const path = 'PI/Watches/Build.md';
    t.vault.files.set(path, t.vault.files.get(path)!.replace('Check the release', 'Check the artifact'));
    const after = await ranking();
    expect(after.text).toContain('Check the artifact');
    expect(after.fingerprint).not.toBe(before.fingerprint);
  });

  it('gives a second watch with the same title its own name', async () => {
    const t = setup();
    await t.watches.create({ title: 'Price', text: 'a' }, signal);
    expect((await t.watches.create({ title: 'Price', text: 'b' }, signal)).name).toBe('Price 2');
  });

  it('has no limit on open watches or on how often one is looked at', async () => {
    const t = setup();
    for (let n = 0; n < 12; n += 1) await t.watches.create({ title: `Watch ${n}`, text: 'x' }, signal);
    expect(await t.watches.list(signal)).toHaveLength(12);
    for (let n = 12; n < 55; n += 1) await t.watches.create({ title: `Watch ${n}`, text: 'x' }, signal);
    // A restart reads every note, not only the first fifty.
    expect(await t.make().list(signal)).toHaveLength(55);
    await expect(t.watches.create({ title: 'Bad', text: 'x', nextLook: new Date(Number.NaN) }, signal)).rejects.toMatchObject({ code: 'invalid' });
    await t.watches.create({ title: 'Build', text: 'x', nextLook: new Date(t.clock.t.getTime() + hours(1)) }, signal);
    const run = t.run();
    await t.watches.look({ name: 'Build', result: 'still running', nextLook: new Date(t.clock.t.getTime() + 60_000) }, run, signal);
    expect(run.looked).toEqual(['Build']);
    expect(t.vault.files.get('PI/Watches/Build.md')).toContain('looked: still running');
    for (let n = 0; n < 12; n += 1) await t.watches.look({ name: 'Build', result: `look ${n}`, nextLook: null }, t.run(`r${n}`), signal);
    expect((await t.watches.list(signal)).find(({ name }) => name === 'Build')?.looksToday).toBe(13);
    await expect(t.watches.look({ name: 'Nothing', result: 'x', nextLook: null }, t.run('ry'), signal)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('shows what a watch costs per day and month, splitting a wake over what woke it', async () => {
    const t = setup();
    await t.watches.create({ title: 'A', text: 'x' }, signal);
    await t.watches.create({ title: 'B', text: 'x' }, signal);
    const run = t.run('wake-1');
    await t.watches.look({ name: 'A', result: 'ok', nextLook: null }, run, signal);
    t.advance(1_000);
    await t.watches.look({ name: 'B', result: 'ok', nextLook: null }, run, signal);
    // The wake cost 0.30 DKK and was woken by 1 event and 2 watches: 0.10 each.
    await t.watches.afterRun({ runId: 'wake-1', costDkk: 0.3, events: 1, run, due: [] }, signal);
    const listed = await t.watches.list(signal);
    expect(listed.map(({ name, looksToday, costTodayDkk, costMonthDkk }) => ({ name, looksToday, costTodayDkk, costMonthDkk })))
      .toEqual([{ name: 'A', looksToday: 1, costTodayDkk: 0.1, costMonthDkk: 0.1 }, { name: 'B', looksToday: 1, costTodayDkk: 0.1, costMonthDkk: 0.1 }]);
  });

  it('records the same watch identity only once in a wake', async () => {
    const t = setup();
    await t.watches.create({ title: 'Build', text: 'x' }, signal);
    const run = t.run('wake-duplicate');
    await t.watches.look({ name: 'Build', result: 'still running', nextLook: null }, run, signal);
    await t.watches.look({ name: 'Build', result: 'still running', nextLook: null }, run, signal);
    expect(run.looked).toEqual(['Build']);
    expect((await t.watches.list(signal))[0]).toMatchObject({ looksToday: 1 });
  });

  it('moves a due watch that got no look an hour ahead, so one stuck watch cannot wake the brain again and again', async () => {
    const t = setup();
    await t.watches.create({ title: 'Stuck', text: 'x', nextLook: new Date(t.clock.t.getTime() + hours(1)) }, signal);
    t.advance(hours(1) + 1);
    await t.watches.afterRun({ runId: 'r', costDkk: 0.1, events: 0, run: t.run('r'), due: ['Stuck'] }, signal);
    expect(await t.watches.nextDueAt(signal)).toEqual(new Date(t.clock.t.getTime() + hours(1)));
    expect(t.vault.files.get('PI/Watches/Stuck.md')).toContain('no look was recorded');
  });

  it('does not report a look as recorded when the ledger cannot count it, and changes nothing', async () => {
    const t = setup();
    await t.watches.create({ title: 'Ledger', text: 'x', nextLook: new Date(t.clock.t.getTime() + hours(1)) }, signal);
    const before = t.vault.files.get('PI/Watches/Ledger.md');
    (t.store as { recordLook: unknown }).recordLook = async () => { throw new Error('sql down'); };
    const run = t.run();
    await expect(t.watches.look({ name: 'Ledger', result: 'x', nextLook: null }, run, signal)).rejects.toMatchObject({ code: 'unavailable' });
    expect(run.looked).toEqual([]);
    expect(t.vault.files.get('PI/Watches/Ledger.md')).toBe(before);
  });

  it('tells the waker whenever a watch is opened, rescheduled or stopped', async () => {
    const t = setup();
    let hints = 0;
    const watches = createWatches({ area: createPiArea({ vault: t.vault }), store: t.store, now: () => t.clock.t, changed: () => { hints += 1; } });
    await watches.create({ title: 'Hinted', text: 'x', nextLook: new Date(t.clock.t.getTime() + hours(1)) }, signal);
    await watches.update({ name: 'Hinted', change: 'sooner', nextLook: new Date(t.clock.t.getTime() + 10 * 60_000) }, signal);
    t.advance(60_000);
    await watches.look({ name: 'Hinted', result: 'ok', nextLook: null }, t.run(), signal);
    await watches.stop({ name: 'Hinted', reason: 'done' }, signal);
    expect(hints).toBe(4);
  });

  it('closes a watch into Closed with a trail line and no next look, and lists it no more', async () => {
    const t = setup();
    await t.watches.create({ title: 'Old', text: 'x', nextLook: new Date(t.clock.t.getTime() + hours(1)) }, signal);
    expect(await t.watches.stop({ name: 'Old', reason: 'Dan said stop' }, signal)).toEqual({ closedAs: 'Old' });
    expect(t.vault.files.has('PI/Watches/Old.md')).toBe(false);
    const closed = t.vault.files.get('PI/Watches/Closed/Old.md')!;
    expect(closed).toContain('closed: Dan said stop');
    expect(closed).not.toContain('jarvis-watch');
    expect(await t.make().list(signal)).toEqual([]);
    expect(await t.watches.nextDueAt(signal)).toBeNull();
    await t.watches.create({ title: 'Old', text: 'again' }, signal);
    expect(await t.watches.stop({ name: 'Old', reason: 'again' }, signal)).toEqual({ closedAs: 'Old 2' });
  });

  it('carries what the brain needs: every open watch in brief, and the due ones in full', async () => {
    const t = setup();
    await t.watches.create({ title: 'Due one', text: 'Check the price of the thing.', nextLook: new Date(t.clock.t.getTime() + 10 * 60_000) }, signal);
    await t.watches.create({ title: 'Later', text: 'Weekly.', nextLook: new Date(t.clock.t.getTime() + hours(48)) }, signal);
    t.advance(11 * 60_000);
    const { sections, lines, due } = await t.watches.sections(t.clock.t, signal);
    expect(due).toEqual(['Due one']);
    expect(lines).toEqual(['watch due: Due one']);
    expect(sections[0]).toContain('Open watches (2');
    expect(sections[0]).toContain('Due one [DUE NOW]');
    expect(sections[1]).toContain('Watch due now: Due one');
    expect(sections[1]).toContain('Check the price of the thing.');
    expect(sections).toHaveLength(2);
  });

  it('reports an unreadable vault as unavailable, and reads again when it is back', async () => {
    const t = setup();
    await t.watches.create({ title: 'A', text: 'x' }, signal);
    const reborn = t.make();
    const read = t.vault.read;
    (t.vault as { read: unknown }).read = async () => { throw new Error('down'); };
    await expect(reborn.list(signal)).rejects.toMatchObject({ code: 'unavailable' });
    (t.vault as { read: unknown }).read = read;
    expect(await reborn.list(signal)).toHaveLength(1);
  });

  it('rereads the latest note and preserves a human edit during a watch update', async () => {
    const t = setup();
    await t.watches.create({ title: 'Deploy', text: 'Watch the deploy.', nextLook: new Date(t.clock.t.getTime() + hours(1)) }, signal);
    await t.watches.list(signal);
    const path = 'PI/Watches/Deploy.md';
    t.vault.files.set(path, t.vault.files.get(path)!.replace('Watch the deploy.', 'Watch the deploy and keep my own note.\n\nDan edit: wait for the database.'));
    await t.watches.update({
      name: 'Deploy',
      change: 'check every hour',
      nextLook: new Date(t.clock.t.getTime() + hours(2)),
    }, signal);
    const saved = t.vault.files.get(path)!;
    expect(saved).toContain('Dan edit: wait for the database.');
    expect(saved).toContain('changed: check every hour');
    expect(await t.make().nextDueAt(signal)).toEqual(new Date(t.clock.t.getTime() + hours(2)));
  });

  it('refreshes the in-memory index after notes are added or removed outside PI', async () => {
    const t = setup();
    expect(await t.watches.list(signal)).toEqual([]);
    await t.watches.create({ title: 'First', text: 'x' }, signal);
    const path = 'PI/Watches/First.md';
    t.vault.files.set(path + '.hidden', 'ignored');
    t.vault.files.set('PI/Watches/Dan added.md', '# Dan added\n\nHuman watch\n\n## Trail\n');
    expect((await t.watches.list(signal)).map(({ name }) => name).sort()).toEqual(['Dan added', 'First']);
    t.vault.files.delete(path);
    expect((await t.watches.list(signal)).map(({ name }) => name)).toEqual(['Dan added']);
  });

  it('reports a genuine repeated Vault conflict instead of overwriting the human revision', async () => {
    const t = setup();
    await t.watches.create({ title: 'Contended', text: 'x' }, signal);
    const path = 'PI/Watches/Contended.md';
    const original = t.vault.write;
    let conflicts = 0;
    t.vault.write = async (notePath, content, message, expected, abort) => {
      if (notePath === path && conflicts < 3) {
        conflicts += 1;
        t.vault.files.set(path, `${t.vault.files.get(path)!.trimEnd()}\n\nDan revision ${conflicts}\n`);
        throw new VaultWriteConflictError();
      }
      return original(notePath, content, message, expected, abort);
    };
    await expect(t.watches.update({ name: 'Contended', change: 'new cadence' }, signal))
      .rejects.toMatchObject({ code: 'conflict' });
    expect(t.vault.files.get(path)).toContain('Dan revision 3');
    expect(t.vault.files.get(path)).not.toContain('changed: new cadence');
  });

  it('pairs cached watch content with the SHA read for that exact content snapshot', async () => {
    let reads = 0;
    const area = {
      async list() {
        return [{ path: 'PI/Watches/Changed.md', sha: 'a'.repeat(40) }];
      },
      async read() {
        reads += 1;
        return {
          content: '# Changed\n\nDan wrote this revision.\n\n## Trail\n',
          sha: 'b'.repeat(40),
        };
      },
    } as never;
    const watches = createWatches({
      area,
      store: createMemoryPiStore(() => new Date('2026-11-16T10:00:00Z')),
      now: () => new Date('2026-11-16T10:00:00Z'),
    });
    await watches.list(signal);
    await watches.list(signal);
    expect(reads).toBe(2);
  });

  it('does not label a parsed pre-write snapshot with a human edit that arrives before reread', async () => {
    const t = setup();
    const path = 'PI/Watches/Atomic.md';
    await t.watches.create({ title: 'Atomic', text: 'The original watch.' }, signal);
    const write = t.vault.write;
    t.vault.write = async (notePath, content, message, expected, abort) => {
      const result = await write(notePath, content, message, expected, abort);
      if (notePath === path) {
        t.vault.files.set(path, content.replace('The original watch.', 'Human edit after PI saved.'));
      }
      return result;
    };
    await t.watches.update({ name: 'Atomic', change: 'PI also changed the trail.' }, signal);
    expect((await t.watches.list(signal))[0]?.excerpt).toContain('Human edit after PI saved.');
  });

  it('caches a newly created watch from the exact reread, not from the attempted create content', async () => {
    const t = setup();
    const path = 'PI/Watches/Created.md';
    const write = t.vault.write;
    t.vault.write = async (notePath, content, message, expected, abort) => {
      const result = await write(notePath, content, message, expected, abort);
      if (notePath === path) {
        t.vault.files.set(path, content.replace('Initial text.', 'Human edit immediately after create.'));
      }
      return result;
    };
    await t.watches.create({ title: 'Created', text: 'Initial text.' }, signal);
    expect((await t.watches.list(signal))[0]?.excerpt).toContain('Human edit immediately after create.');
  });
});

it('derives from real read handles, carries the question through the compact situation, baselines, cites and honours a later decline', async () => {
  const t = setup();
  const now = () => t.clock.t;
  const owner = '00000000-0000-4000-8000-000000000001';
  const proactive = createMemoryProactiveStore(owner, now);
  const settings = async () => {
    const s = await proactive.settings.read();
    return { ...s, paused: false, sources: { ...s.sources, news: true, notes: true } };
  };
  const area = createPiArea({ vault: t.vault });
  let calls = 0;
  let page = 'old';
  const make = () => createPicture({ area, now, settings, fetch: async url => {
    calls++;
    expect(url.hostname).toBe('example.org');
    return '<rss><channel><item><title>' + page + '</title><link>https://example.org/' + page +
      '</link><pubDate>' + now().toUTCString() + '</pubDate></item></channel></rss>';
  } });
  const run: PiBrainRun = { ...t.run(), reviewWatches: true };
  const derive = { why: 'Capacity determines whether to continue', change: 'A new limit', inferred: true,
    refs: ['Plan.md'], stop: 'Once decided', address: 'https://example.org' };
  const save = (address = derive.address, name = 'Can the plan proceed?', r = run) =>
    make().reconcile(name, { ...derive, address }, 'Awaiting evidence', new Date(now().getTime() + hours(2)), r, signal);
  await expect(save()).rejects.toThrow(/original/u);
  for (const path of ['Plan.md', 'p0.md']) withWakeReadEvidence(run, 'vault_read', { path, sha: 'v1', content: 'Example' }, now());
  await expect(save(undefined, undefined, { ...run, reviewWatches: false })).rejects.toThrow(/authorised/u);
  for (const address of ['https://private.example.org', 'https://example.org/private', 'https://example.org?x=y',
    'https://example.org:443', 'https://127.0.0.1', 'https://github.com/group/name/data', 'https://example.github.io'])
    await expect(save(address)).rejects.toThrow(/bare HTTPS/u);
  expect(calls).toBe(0);
  const watch = await save();
  const picture = make();
  const watches = createWatches({ area, now, store: t.store, picture });
  expect(await watches.nextDueAt(signal)).toEqual(new Date(watch.next!));
  const events: ProactiveEventInput[] = [];
  const sink = { enqueue: async (e: ProactiveEventInput) => { events.push(e); } };
  await picture.poll(sink, signal);
  expect(events).toHaveLength(0);
  const store = createMemoryPiSituationStore();
  const service = createPiSituationService({ store, owner, proactive, now, sources: [], watches: picture.active });
  const observedAt = now().toISOString();
  await service.observe('notes', { source: 'notes', observedAt, state: 'ok', reason: null,
    facts: [{ ref: 'note:Plan.md', kind: 'note', label: 'Plan', observedAt, text: JSON.stringify({ path: 'Plan.md', sha: 'v1' }) }] }, signal);
  const state = (await service.read(signal)).state!;
  expect(state.facts[0]?.text).toContain(derive.why);
  expect(state.followUps[0]).toMatchObject({ refIds: [state.refs[0]!.id], dueAt: null });
  t.advance(hours(1));
  page = 'new';
  await make().poll(sink, signal);
  await make().poll(sink, signal);
  expect(events).toHaveLength(1);
  const event = { ...events[0]!, id: 'outside', receivedAt: now(), attempts: 1, detail: events[0]!.detail! };
  expect((await watches.ranking('', signal)).related(event)).toEqual([0]);
  const look: PiBrainRun = { ...t.run(), watchChanges: [event] };
  await expect(picture.readChanges(['other'], look, signal)).rejects.toThrow(/this wake/u);
  expect(look.readChanges).toBeUndefined();
  await picture.readChanges(['outside'], look, signal);
  expect(look.readChanges?.get('outside')).toBe('https://example.org/new');
  const beforeRetry = (await picture.active(signal))[0]!;
  const retryAt = new Date(now().getTime() + hours(3));
  await picture.retryLook(watch.id, beforeRetry.next!, retryAt, signal);
  await picture.retryLook(watch.id, beforeRetry.next!, new Date(now().getTime() + hours(4)), signal);
  expect((await picture.active(signal))[0]).toEqual({ ...beforeRetry, next: retryAt.toISOString() });
  const fingerprint = (await watches.ranking('', signal)).fingerprint;
  await picture.revise(watch.id, 'Another look', null, signal);
  expect((await watches.ranking('', signal)).fingerprint).toBe(fingerprint);
  expect((await service.read(signal)).state!.facts).toHaveLength(1);
  const updated = now().toISOString();
  await service.observe('notes', { source: 'notes', observedAt: updated, state: 'ok', reason: null,
    facts: ['Plan.md', 'p0.md'].map(path => ({ ref: 'note:' + path, kind: 'note', label: path, observedAt: updated,
      text: JSON.stringify({ path, sha: path === 'p0.md' ? 'v2' : 'v1' }) })) }, signal);
  expect((await service.read(signal)).state!.facts).toHaveLength(1);
  await picture.stop(watch.id, 'No longer needed', '34', signal);
  expect((await service.read(signal)).state!.facts).toEqual([]);
  await expect(save(undefined, 'A different wording')).rejects.toThrow(/stopped/u);
  expect(await watches.nextDueAt(signal)).toBeNull();
  const next = await picture.reconcile('What is the new deadline?', { ...derive, change: 'A new deadline' },
    'Waiting for evidence', null, run, signal);
  expect(next.id).not.toBe(watch.id);
  // A later writer adds a field and an older one appends a watch trail and next-look marker.
  const newer = t.vault.files.get(picturePath)!.replace('"open":[{', '"open":[{"future":true,') +
    '\n- Old trail entry\n<!-- jarvis-watch:next=2026-11-18T10:00:00Z -->\n';
  t.vault.files.set(picturePath, newer);
  expect(await picture.active(signal)).toHaveLength(1);
  await picture.revise(next.id, 'Checked', null, signal);
  expect(t.vault.files.get(picturePath)).toContain('"future":true');
  t.vault.files.set(picturePath, 'Unreadable');
  expect(await picture.active(signal)).toEqual([]);
  expect(await picture.list(signal)).toMatchObject({ unavailable: true });
  expect(await watches.ranking('', signal)).toMatchObject({ unavailable: true });
  expect((await watches.sections(now(), signal)).due).toEqual([]);
  await expect(picture.revise(next.id, 'Checked', null, signal)).rejects.toThrow();
  expect(t.vault.files.get(picturePath)).toBe('Unreadable');
  t.vault.files.delete(picturePath);
  t.vault.files.set('PI/Watches/Closed/Current.focus.md', newer);
  expect(await picture.readable(signal)).toBe(false);
  await expect(save()).rejects.toThrow(/archived/u);
  expect(t.vault.files.has(picturePath)).toBe(false);
});

it('surfaces actionable context, coverage, freshness and evidence for due uncovered derived questions and records lastTold on direct watch citations (#2579)', async () => {
  const t = setup('2026-11-16T08:00:00Z');
  const now = () => t.clock.t;
  const owner = '00000000-0000-4000-8000-000000000001';
  const proactive = createMemoryProactiveStore(owner, now);
  const settings = async () => {
    const s = await proactive.settings.read();
    return { ...s, paused: false, sources: { ...s.sources, news: true, notes: true } };
  };
  const area = createPiArea({ vault: t.vault });
  const picture = createPicture({
    area,
    now,
    settings,
    fetch: async url => {
      if (url.hostname === 'example.org') {
        return `<rss><channel><item><title>Init</title><link>https://example.org/init</link><pubDate>${now().toUTCString()}</pubDate></item></channel></rss>`;
      }
      return '<html><body>No feed on this site</body></html>';
    },
  });
  const reviewRun: PiBrainRun = { ...t.run('review-1'), reviewWatches: true };
  for (const path of ['p0.md', 'Topics/Earlier.md', 'Topics/Later.md']) {
    withWakeReadEvidence(reviewRun, 'vault_read', { path, sha: `sha-${path}`, content: 'Example' }, now());
  }
  const withFeed = await picture.reconcile(
    'Earlier topic with feed',
    {
      why: 'Track routine releases',
      change: 'New release published',
      inferred: false,
      refs: ['Topics/Earlier.md'],
      stop: 'When upgraded',
      address: 'https://example.org',
    },
    'Initial check',
    new Date(now().getTime() + hours(24)),
    reviewRun,
    signal,
  );
  const uncovered = await picture.reconcile(
    'Later priority without feed',
    {
      why: 'Decide before autumn registration closes',
      change: 'Registration date or pricing published',
      inferred: false,
      refs: ['p0.md', 'Topics/Later.md'],
      stop: 'Once registered or declined',
      address: 'https://example.net',
    },
    'No dates posted yet on last review',
    new Date(now().getTime() + hours(2)),
    reviewRun,
    signal,
  );
  // Poll once: earlier topic gets a feed; later priority remains uncovered with no automatic reader.
  const events: ProactiveEventInput[] = [];
  await picture.poll({ enqueue: async e => { events.push(e); } }, signal);
  expect(events).toHaveLength(0);

  const watches = createWatches({ area, now, store: t.store, picture });
  t.advance(hours(2) + 60_000);

  const wake = await watches.sections(now(), signal);
  expect(wake.due).toEqual([uncovered.id]);
  expect(wake.lines).toEqual([`derived watch due: Later priority without feed`]);
  expect(wake.evidence).toEqual([expect.objectContaining({
    source: 'notes',
    ref: `watch:${uncovered.id}`,
    identity: picturePath,
    label: 'Later priority without feed',
    observedAt: uncovered.next,
    origin: 'event',
  })]);

  const overview = wake.sections.find(s => s.includes('Active derived questions'))!;
  expect(overview).toContain(withFeed.id);
  expect(overview).toContain('feed verified');
  expect(overview).toContain(`${uncovered.id} | Later priority without feed [DUE NOW] | uncovered (no automatic reader)`);
  expect(overview).toContain('never told');

  const detail = wake.sections.find(s => s.includes(`Derived watch due now: Later priority without feed`))!;
  expect(detail).toContain(`Event ID for this watch: ${JSON.stringify(`watch:${uncovered.id}`)} (notes)`);
  expect(detail).toContain('Why: Decide before autumn registration closes');
  expect(detail).toContain('Change that matters: Registration date or pricing published');
  expect(detail).toContain('Stop when: Once registered or declined');
  expect(detail).toContain('Coverage: uncovered (no automatic public reader; verify directly with permitted tools such as search_web or vault_read)');
  expect(detail).toContain('Address: https://example.net');
  expect(detail).toContain('notes:Topics/Later.md');
  expect(detail).toContain('Freshness: checked ');
  expect(detail).toContain('last told never');
  expect(detail).toContain('Last look: No dates posted yet on last review');
  expect(detail).toContain(`watch_look (name: ${JSON.stringify(uncovered.id)})`);

  // No-news quiet run does not fabricate a lastTold marker.
  await picture.told(t.run('quiet-run'), signal);
  expect((await picture.active(signal)).find(f => f.id === uncovered.id)?.lastTold).toBeUndefined();

  // Direct message citing watch:<id> records lastTold with its own standing reference (never guessing a URL from message text).
  const sentRun: PiBrainRun = {
    ...t.run('told-run'),
    sent: [{
      messageId: 'msg-42',
      text: 'Registration is now open: https://example.net/register?q=private-query.',
      title: 'Registration open',
      eventRefs: [`watch:${uncovered.id}`],
    }],
  };
  await picture.told(sentRun, signal);
  const updated = (await picture.active(signal)).find(f => f.id === uncovered.id);
  expect(updated?.lastTold).toMatchObject({
    message: 'msg-42',
    event: `watch:${uncovered.id}`,
    link: 'https://example.net/',
    kind: 'standing',
  });
});

it('preserves per-watch feed receipts and distinct standing references across two questions and two links in one mixed message (#2579)', async () => {
  const t = setup('2026-11-16T08:00:00Z');
  const now = () => t.clock.t;
  const owner = '00000000-0000-4000-8000-000000000001';
  const proactive = createMemoryProactiveStore(owner, now);
  const settings = async () => {
    const s = await proactive.settings.read();
    return { ...s, paused: false, sources: { ...s.sources, news: true, notes: true } };
  };
  const area = createPiArea({ vault: t.vault });
  const picture = createPicture({
    area,
    now,
    settings,
    fetch: async url => {
      if (url.hostname === 'example.org') {
        return `<rss><channel><item><title>Init</title><link>https://example.org/init</link><pubDate>${now().toUTCString()}</pubDate></item></channel></rss>`;
      }
      return '<html><body>No feed</body></html>';
    },
  });

  const reviewRun: PiBrainRun = { ...t.run('review'), reviewWatches: true };
  withWakeReadEvidence(reviewRun, 'vault_read', { path: 'p0.md', sha: 'sha-p0', content: 'A and B and C' }, now());
  const q1 = await picture.reconcile(
    'Alpha release watch',
    { why: 'Track alpha', change: 'New alpha release', inferred: false, refs: ['p0.md'], stop: 'Done', address: 'https://example.org' },
    'Checked alpha',
    new Date(now().getTime() + hours(1)),
    reviewRun,
    signal,
  );
  const q2 = await picture.reconcile(
    'Beta schedule watch',
    { why: 'Track beta', change: 'Beta dates posted', inferred: false, refs: ['p0.md'], stop: 'Done', address: 'https://example.net' },
    'Checked beta',
    new Date(now().getTime() + hours(1)),
    reviewRun,
    signal,
  );
  const q3 = await picture.reconcile(
    'Internal note follow-up',
    { why: 'Track note', change: 'Note updated', inferred: false, refs: ['p0.md'], stop: 'Done' },
    'Checked note',
    new Date(now().getTime() + hours(1)),
    reviewRun,
    signal,
  );

  // Poll once so Q1 has a verified feed while Q2 stays uncovered.
  await picture.poll({ enqueue: async () => {} }, signal);

  const feedEvent: QueuedEvent = {
    id: 'ev-alpha',
    source: 'news',
    kind: 'watch.changed',
    identity: 'watch:alpha-v2',
    dedupeKey: 'watch:alpha-v2',
    summary: 'A watched source changed',
    detail: { watchId: q1.id, link: 'https://example.org/releases/v2', content: 'Alpha v2 released' },
    occurredAt: now(),
    receivedAt: now(),
    status: 'pending',
    attempts: 0,
  };
  const mixedRun: PiBrainRun = {
    ...t.run('mixed-morning'),
    watchChanges: [feedEvent],
    sent: [{
      messageId: 'msg-mixed',
      title: 'Morning check-in',
      text: 'Alpha v2 is out at https://example.org/releases/v2 and Beta details at https://example.net/search?q=private-owner-query.',
      eventRefs: ['ev-alpha', `watch:${q1.id}`, `watch:${q2.id}`, `watch:${q3.id}`],
    }],
  };
  await picture.readChanges(['ev-alpha'], mixedRun, signal);
  await picture.told(mixedRun, signal);

  const active = await picture.active(signal);
  const afterQ1 = active.find(f => f.id === q1.id);
  const afterQ2 = active.find(f => f.id === q2.id);
  const afterQ3 = active.find(f => f.id === q3.id);

  // Q1 preserves its exact feed/event finding receipt even when watch:<id1> is also cited.
  expect(afterQ1?.lastTold).toMatchObject({
    message: 'msg-mixed',
    event: 'ev-alpha',
    link: 'https://example.org/releases/v2',
    kind: 'finding',
  });
  // Q2 keeps its own bare standing reference — never Q1's link and never the private query URL from message.text.
  expect(afterQ2?.lastTold).toMatchObject({
    message: 'msg-mixed',
    event: `watch:${q2.id}`,
    link: 'https://example.net/',
    kind: 'standing',
  });
  // Q3 (no address) falls back to the watch document path — never any link from message.text.
  expect(afterQ3?.lastTold).toMatchObject({
    message: 'msg-mixed',
    event: `watch:${q3.id}`,
    link: picturePath,
    kind: 'standing',
  });

  // Wake context labels findings and standing references distinctly.
  const watches = createWatches({ area, now, store: t.store, picture });
  t.advance(hours(1) + 60_000);
  const wake = await watches.sections(now(), signal);
  const q1Detail = wake.sections.find(s => s.includes('Derived watch due now: Alpha release watch'))!;
  const q2Detail = wake.sections.find(s => s.includes('Derived watch due now: Beta schedule watch'))!;
  expect(q1Detail).toContain('(finding: https://example.org/releases/v2)');
  expect(q2Detail).toContain('(standing reference: https://example.net/)');
});

it('keeps ranking payload within 6000 chars with room for questions and gates addressed public watches when news is disabled', async () => {
  const t = setup();
  const area = createPiArea({ vault: t.vault });
  const now = () => t.clock.t;
  const proactive = createMemoryProactiveStore('owner');
  await proactive.settings.patch({ sources: { notes: true, news: true, mail: true } });
  const settings = () => proactive.settings.read();
  const picture = createPicture({
    area,
    now,
    settings,
    fetch: async () => '<html><body>No feed</body></html>',
  });
  const watches = createWatches({ area, now, store: t.store, picture });

  // Unrelated private standing watch in PI/Watches/*.md.
  await watches.create({
    title: 'Private standing note check',
    text: 'Check local project status weekly',
    nextLook: new Date(now().getTime() + hours(1)),
  }, signal);

  const reviewRun: PiBrainRun = { ...t.run(), reviewWatches: true };
  withWakeReadEvidence(reviewRun, 'vault_read', { path: 'p0.md', sha: 'sha-p0', content: 'P0 priorities' }, now());
  const addressed = await picture.reconcile(
    'Public site watch',
    { why: 'Track public dates', change: 'Dates posted', inferred: false, refs: ['p0.md'], stop: 'Done', address: 'https://example.net' },
    'None yet',
    new Date(now().getTime() + hours(1)),
    reviewRun,
    signal,
  );
  const privateDerived = await picture.reconcile(
    'Private note derived watch',
    { why: 'Track private note', change: 'Note updated', inferred: false, refs: ['p0.md'], stop: 'Done' },
    'None yet',
    new Date(now().getTime() + hours(1)),
    reviewRun,
    signal,
  );

  // Oversized priorities string cannot crowd out questions inside the 6000-char ranking payload.
  const ranked = await watches.ranking('x'.repeat(10_000), signal);
  expect(ranked.text.length).toBeLessThanOrEqual(6_000);
  const parsed = JSON.parse(ranked.text) as { priorities: string; questions: Array<{ question: string }> };
  expect(parsed.questions.map(q => q.question)).toContain('Public site watch');
  expect(parsed.questions.map(q => q.question)).toContain('Private note derived watch');

  // Disabling news hides addressed public watches, removes search_web guidance, and preserves private watches.
  await proactive.settings.patch({ sources: { news: false } });
  t.advance(hours(1) + 60_000);
  const wake = await watches.sections(now(), signal);
  expect(wake.due).toContain('Private standing note check');
  expect(wake.due).toContain(privateDerived.id);
  expect(wake.due).not.toContain(addressed.id);
  expect(wake.sections.join('\n')).not.toContain('Public site watch');
  expect(wake.sections.join('\n')).not.toContain('search_web');
  expect(wake.sections.join('\n')).toContain('Private note derived watch');
  expect(wake.sections.join('\n')).toContain('Private standing note check');

  // told() refuses to record lastTold when a supporting source (news for addressed watch) is disabled.
  await picture.told({
    ...t.run('disabled-news-told'),
    sent: [{ messageId: 'm-1', title: 'Update', text: 'Update', eventRefs: [`watch:${addressed.id}`] }],
  }, signal);
  await proactive.settings.patch({ sources: { news: true } });
  expect((await picture.active(signal)).find(f => f.id === addressed.id)?.lastTold).toBeUndefined();
});

vi.mock('node:https', async importOriginal => ({ ...await importOriginal<typeof import('node:https')>(), request: vi.fn() }));

it('stops discovery at a redirected private address before trying any fallback paths', async () => {
  const request = vi.mocked(httpsRequest);
  request.mockImplementationOnce(((_url: URL, _options: unknown, respond: (response: unknown) => void) => ({
    setTimeout() {}, on() {},
    end() { respond({ statusCode: 302, headers: { location: 'https://127.0.0.1/feed' }, destroy() {} }); },
  })) as unknown as typeof httpsRequest);
  const result = await discoverWatchFeed('https://example.org', fetchWatchFeed, signal, new Date());
  expect(result).toEqual({ failure: 'blocked_address' });
  expect(request).toHaveBeenCalledOnce();
});
