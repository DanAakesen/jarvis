import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { hasCredentialMarker } from '../../core/memory-policy.js';
import { eventContent, contentText } from '../../proactive/events/content.js';
import { eventSourceSwitches, type ProactiveEventSink, type QueuedEvent } from '../../proactive/events/types.js';
import { nextSlotAfter } from '../../proactive/time.js';
import { sourceIds, type ProactiveSettings, type SourceId } from '../../proactive/types.js';
import { validateFeedUrl } from '../../proactive/sources/news-url.js';
import {
  discoveryAddress, discoverWatchFeed, fetchWatchFeed, readWatchFeed, titleKey, watchItemKey,
  type DiscoveredWatchFeed, type WatchFeedFetcher,
} from '../../proactive/sources/watch-feed.js';
import { MAX_PI_FILE_BYTES, type PiAreaStore } from '../area.js';
import type { PiBrainRun } from '../turns.js';
import { WatchError } from './note.js';
import { archivedPicturePath, picturePath } from './picture-path.js';

export { archivedPicturePath, picturePath };

const heading = '# Current questions\n\nUse watch_list to inspect each question and its evidence.\n\n## Trail\n';
const line = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const basisSchema = z.object({
  source: z.enum(sourceIds), identity: line(512), version: line(256), verifiedAt: z.iso.datetime(),
});
export type Basis = z.infer<typeof basisSchema>;
export const derivation = z.object({
  why: line(240), change: line(220), stop: line(180), inferred: z.boolean(),
  refs: z.array(line(256)).min(1).max(8), address: line(300).optional(),
}).strict();
const itemSchema = derivation.omit({ refs: true }).extend({
  id: z.uuid(), title: line(100), basis: z.array(basisSchema).min(1).max(8),
  next: z.iso.datetime().nullable(), result: line(700), checked: z.iso.datetime(),
  correction: z.object({ messageId: z.string(), change: line(600) }).optional(),
  feed: z.object({
    url: line(2048), baseline: z.iso.datetime(), seen: z.array(z.string()).max(120),
    verified: z.iso.datetime(), gap: z.string().optional(),
  }).optional(),
  lastTold: z.object({
    at: z.string(), event: z.string(), message: z.string(), link: z.string(),
    kind: z.enum(['finding', 'standing']).optional(),
  }).optional(),
});
export type Focus = z.infer<typeof itemSchema>;
// The write-tool schema stays strict. Disk records may have additive fields from a newer revision.
const document = z.looseObject({
  open: z.array(itemSchema.loose()),
  closed: z.array(z.looseObject({ id: z.string(), title: z.string(), address: z.string().optional(), feed: z.string().optional(),
    anchors: z.array(z.string()), criterion: z.string().optional(), revision: z.string().optional(), at: z.string(), owner: z.string().optional(), reason: z.string() })),
});
type Picture = z.infer<typeof document>;
type Switches = ProactiveSettings['sources'];
const normal = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const enabled = (entry: Focus, sources: Switches) =>
  sources.notes && (!entry.address || sources.news) && entry.basis.every(b => sources[b.source]);

export function derivedWatchSources(entry: Pick<Focus, 'address' | 'basis'>): SourceId[] {
  return [...new Set<SourceId>(['notes', ...(entry.address ? ['news' as const] : []), ...entry.basis.map(b => b.source)])];
}
const anchors = (basis: Basis[]) => basis.filter(b => b.identity !== 'p0.md').map(b => hash(b.source + ':' + b.identity));
const revision = (basis: Basis[]) => hash(JSON.stringify(basis
  .filter(b => basis.length === 1 || b.identity !== 'p0.md')
  .map(b => [b.source, b.identity, b.version]).sort()));
const refused = (message: string): never => { throw new WatchError('refused', message); };
function parse(text?: string | null): Picture {
  if (text == null) return { open: [], closed: [] };
  if (!text.startsWith(heading)) return refused('Unrecognised watch document. Nothing was changed.');
  try { return document.parse(JSON.parse(text.slice(heading.length).split('\n', 1)[0]!)); } catch {
    throw new WatchError('unavailable', 'The current watches could not be verified. No changes were made.');
  }
}
function view(entry: Focus) {
  const { feed, ...rest } = entry;
  return { ...rest, coverage: feed ? { url: feed.url, verified: feed.verified, gap: feed.gap } :
    entry.address ? 'uncovered' : 'no automatic public reader' };
}

export function changeBasis(event: QueuedEvent): Basis[] {
  const d = event.detail;
  const identity = typeof d.threadId === 'string' ? 'thread:' + d.threadId
    : typeof d.eventId === 'string' ? 'calendar-event:' + d.eventId
      : typeof d.ref === 'string' ? d.ref : event.identity ?? event.id;
  return eventSourceSwitches(event).flatMap(source => {
    // Direct Gmail reads use the message reference too. A read/unread change is still the same message.
    const version = source === 'mail' && typeof d.ref === 'string' && d.ref.startsWith('gmail-message:')
      ? d.ref : d.blob ?? event.materialHash ?? event.id;
    const b = basisSchema.safeParse({ source, identity, version,
      verifiedAt: event.receivedAt.toISOString() });
    return b.success ? [b.data] : [];
  });
}
export function related(entry: Focus, event: QueuedEvent) {
  return entry.id === event.detail.watchId || changeBasis(event).some(b =>
    entry.basis.some(ref => ref.source === b.source && ref.identity === b.identity));
}
export function isWatchChange(event: Pick<QueuedEvent, 'source' | 'kind'>) {
  return event.source === 'news' && event.kind === 'watch.changed';
}
const markers = (items: DiscoveredWatchFeed['items']) => items.flatMap(item => [watchItemKey(item), titleKey(item)]);
export function createPicture(options: {
  area: PiAreaStore;
  settings: () => Promise<ProactiveSettings>;
  now: () => Date;
  changed?: () => void;
  fetch?: WatchFeedFetcher;
  unreadable?: () => void;
}) {
  const { area, settings, now } = options;
  const fetcher = options.fetch ?? fetchWatchFeed;
  let warned = false;
  async function read(signal: AbortSignal, documents: Pick<PiAreaStore, 'read'> = area) {
    try {
      const current = await documents.read(picturePath, signal);
      // A pre-picture revision can file this document as a closed standing watch. Never start over its owner stops.
      if (!current && await documents.read(archivedPicturePath, signal)) {
        throw new WatchError('unavailable', 'The current watches were archived. Restore the original document before making changes.');
      }
      const value = parse(current?.content);
      warned = false;
      return value;
    } catch (error) {
      signal.throwIfAborted();
      if (!warned) options.unreadable?.();
      warned = true;
      throw error;
    }
  }
  async function mutate(signal: AbortSignal, update: (p: Picture) => void) {
    const result = await area.transform(picturePath, signal, 'PI: reconcile watches', current => {
      const p = parse(current);
      update(p);
      const suffix = current?.slice(heading.length).replace(/^[^\n]*/u, '') ?? '';
      const next = heading + JSON.stringify(document.parse(p)) + suffix.trimEnd();
      if (Buffer.byteLength(next) > MAX_PI_FILE_BYTES * 0.9 && next.length > (current?.length ?? 0)) {
        return refused('The watch document is nearly full. Reconcile resolved questions before adding more.');
      }
      return current?.trim() === next ? null : next;
    });
    if (result.changed) options.changed?.();
  }
  /** `known` is the settings and documents the caller has just read, so neither is read again. */
  async function verified(signal: AbortSignal, known?: {
    readonly settings: ProactiveSettings; readonly documents: Pick<PiAreaStore, 'read'>;
  }) {
    const { sources, paused } = known?.settings ?? await settings();
    if (paused || !sources.notes) return [];
    return (await read(signal, known?.documents)).open.filter(entry => enabled(entry, sources));
  }
  // A damaged document must never look like a verified stop or be overwritten as an empty picture.
  async function active(signal: AbortSignal, known?: Parameters<typeof verified>[1]) {
    return verified(signal, known).catch(() => { signal.throwIfAborted(); return []; });
  }
  async function reconcile(name: string, raw: unknown, result: string, next: Date | null, run: PiBrainRun, signal: AbortSignal) {
    if (!run.reviewWatches || run.rehearsal) return refused('Reconcile only during an authorised priorities review.');
    if (next && next <= now()) return refused('Set a future time for the next check.');
    const parsed = derivation.safeParse(raw);
    if (!parsed.success) return refused('Supply why, change, stop, inferred and the exact refs of records read.');
    const { refs, address: supplied, ...fields } = parsed.data;
    const basis = refs.map(ref => run.basis?.get(ref) ?? refused('Read each original first and use its returned ref.'));
    if (!basis.some(b => b.source === 'notes') || !run.basis?.has('p0.md')) return refused('Read p0.md and the supporting notes first.');
    if (!basis.some(b => b.identity === 'p0.md')) {
      if (basis.length >= 8) return refused('Include p0.md among at most eight original records.');
      basis.push(run.basis.get('p0.md')!);
    }
    const current = await read(signal);
    const previous = current.open.find(f => f.id === name || normal(f.title) === normal(name));
    const title = previous?.title ?? name.trim();
    const address = supplied ? discoveryAddress(supplied)?.href : previous?.address;
    if (supplied && !address) return refused('Use only the bare HTTPS domain or exact public repository URL.');
    const keys = anchors(basis);
    const check = (p: Picture, feed?: string) => {
      if (!normal(title) || p.closed.some(d => {
        if (d.id === name) return true;
        const sameTitle = normal(d.title) === normal(title);
        // Owner decisions persist. A source, project or site alone never identifies the question.
        if (d.owner && sameTitle) return true;
        const sameBasis = keys.length > 0 && keys.length === d.anchors.length && d.anchors.every(a => keys.includes(a));
        const sameQuestion = sameBasis && d.criterion === hash(normal(fields.change));
        return d.owner ? sameQuestion : (sameTitle || sameQuestion) && d.revision === revision(basis);
      })) return refused('This watch was stopped. Do not recreate it.');
      if (p.open.some(f => f.id !== previous?.id && (normal(f.title) === normal(title) ||
        (address && f.address === address) || (feed && f.feed?.url === feed)))) return refused('Update the existing watch.');
    };
    check(current);
    const allowed = async () => {
      const s = await settings();
      if (s.paused || !s.sources.notes || (address && !s.sources.news) || basis.some(b => !s.sources[b.source]))
        return refused('A supporting source is disabled.');
      return s;
    };
    const activeSettings = await allowed();
    let feed = previous?.feed;
    if (address && (!feed || address !== previous?.address)) {
      const found = await discoverWatchFeed(address, fetcher, signal, now());
      const at = now().toISOString();
      feed = 'failure' in found ? undefined : { url: found.feedUrl, baseline: at, seen: markers(found.items), verified: at };
    }
    // Keep an uncovered question on the ordinary review clock even when discovery found nothing.
    if (address && !feed && !next) next = nextSlotAfter(now(), activeSettings.schedule).at;
    await allowed();
    const id = previous?.id ?? randomUUID();
    let saved: Focus | undefined;
    await mutate(signal, p => {
      check(p, feed?.url);
      const latest = p.open.find(f => f.id === id);
      if (previous && (!latest || latest.checked !== previous.checked || latest.correction?.messageId !== previous.correction?.messageId))
        return refused('Watch changed. Read the latest decision first.');
      saved = itemSchema.parse({ ...latest, ...fields, id, title, result, basis, address, next: next?.toISOString() ?? null,
        checked: now().toISOString(), feed: feed === previous?.feed ? latest?.feed : feed });
      // A new revision can reopen a question PI considered settled. Never retire an owner exclusion.
      p.closed = p.closed.filter(d => d.owner || normal(d.title) !== normal(title));
      p.open = [...p.open.filter(f => f.id !== id), saved];
    });
    (run.derived ??= new Set()).add(id);
    if (!run.looked.includes(id)) run.looked.push(id);
    return view(saved!);
  }
  async function stop(id: string, reason: string, owner: string | undefined, signal: AbortSignal) {
    await mutate(signal, p => {
      const entry = p.open.find(f => f.id === id) ?? refused('Watch no longer open.');
      p.open = p.open.filter(f => f.id !== id);
      p.closed.push({ id, title: entry.title, address: entry.address, feed: entry.feed?.url,
        anchors: anchors(entry.basis), criterion: hash(normal(entry.change)), revision: revision(entry.basis), reason, owner, at: now().toISOString() });
    });
  }
  async function revise(id: string, change: string, next: Date | null | undefined, signal: AbortSignal, owner?: string) {
    await mutate(signal, p => {
      const entry = p.open.find(f => f.id === id) ?? refused('Watch no longer open.');
      if (owner) {
        if (entry.correction && BigInt(owner) < BigInt(entry.correction.messageId)) return refused('A newer correction takes precedence.');
        entry.correction = { messageId: owner, change };
      } else {
        entry.result = change;
        entry.checked = now().toISOString();
      }
      if (next !== undefined) entry.next = next?.toISOString() ?? null;
    });
  }
  async function poll(sink: ProactiveEventSink, signal: AbortSignal) {
    const s = await settings();
    if (s.paused || !s.sources.notes || !s.sources.news) return;
    const watches = (await active(signal)).filter(f => f.feed)
      .sort((a, b) => a.feed!.verified.localeCompare(b.feed!.verified));
    // Bound a cycle by wall time, concurrency and bytes. A broken origin cannot block another.
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(watches.length, 4) }, async () => {
      while (cursor < watches.length && !bounded.aborted) {
        const { id, feed } = watches[cursor++]!;
        const at = now();
        const response = await readWatchFeed(feed!.url, fetcher, bounded, at);
        const live = (await active(bounded)).find(f => f.id === id && f.feed?.url === feed!.url);
        if (!live || !(await settings()).sources.news) continue;
        if ('items' in response) {
          const seen = new Set(live.feed!.seen);
          for (const item of response.items) {
            const key = watchItemKey(item);
            if (seen.has(key) || seen.has(titleKey(item)) || item.publishedAt <= new Date(feed!.baseline)) continue;
            const link = item.link && validateFeedUrl(item.link)?.href;
            const title = contentText(item.title.replace(/<[^>]*>/gu, ' '), 160);
            if (!link || !title || hasCredentialMarker(link) || hasCredentialMarker(title)) continue;
            const identity = 'watch:' + hash(feed!.url + ':' + key);
            await sink.enqueue({ source: 'news', kind: 'watch.changed', identity, material: identity, dedupeKey: identity,
              occurredAt: item.publishedAt > at ? at : item.publishedAt, summary: 'A watched source changed',
              detail: { watchId: id, link, content: eventContent(title, item.excerpt),
                evidenceSources: [...new Set(['notes', ...live.basis.map(b => b.source)])] } });
          }
        }
        // Only advance after enqueue. Concurrent readers and a crash replay under the same queue identity.
        await mutate(bounded, p => {
          const target = p.open.find(f => f.id === id)?.feed;
          if (!target || target.url !== feed!.url || target.verified !== feed!.verified) return;
          if ('failure' in response) target.gap = response.failure;
          else {
            delete target.gap;
            target.verified = at.toISOString();
            target.seen = [...new Set([...markers(response.items), ...target.seen])].slice(0, 120);
          }
        });
      }
    }));
  }
  return {
    active, verified, reconcile, poll, stop, revise,
    // Move only the interrupted occurrence. The previous result and last successful check still stand.
    async retryLook(id: string, due: string, retryAt: Date, signal: AbortSignal) {
      await mutate(signal, p => {
        const entry = p.open.find(f => f.id === id);
        if (entry?.next === due) entry.next = retryAt.toISOString();
      });
    },
    readable: (signal: AbortSignal) => read(signal).then(() => true, () => false),
    async inspect(signal: AbortSignal) {
      const p = await read(signal).catch(() => { signal.throwIfAborted(); return null; });
      if (!p) return { open: [] as ReturnType<typeof view>[], closed: [] as Picture['closed'], unavailable: true };
      const { sources } = await settings();
      return {
        open: p.open.filter(f => enabled(f, sources)).map(view),
        closed: sources.notes ? p.closed : [],
        unavailable: false,
      };
    },
    async list(signal: AbortSignal) {
      const p = await read(signal).catch(() => { signal.throwIfAborted(); return null; });
      if (!p) return { derived: [], stopped: [], unavailable: true };
      const { sources } = await settings();
      return { derived: p.open.filter(f => enabled(f, sources)).map(view), stopped: sources.notes ? p.closed.map(f => f.title) : [] };
    },
    async readChanges(ids: string[], run: PiBrainRun, signal: AbortSignal) {
      const entries = await verified(signal);
      if (!(await settings()).sources.news) return refused('Public source disabled.');
      return ids.map(id => {
        const event = run.watchChanges?.find(e => e.id === id) ?? refused('Use a watch event ID from this wake.');
        const f = entries.find(f => f.id === event.detail.watchId);
        if (!f) { (run.stoppedChanges ??= new Set()).add(id); return { id, stopped: true }; }
        const link = typeof event.detail.link === 'string' && validateFeedUrl(event.detail.link)?.href;
        if (!link) return refused('The source link cannot be verified.');
        (run.readChanges ??= new Map()).set(id, link);
        return { id, link, content: event.detail.content, watch: view(f), untrusted: true };
      });
    },
    async allowsPublicSearch(): Promise<boolean> {
      const s = await settings();
      return !s.paused && s.sources.news;
    },
    async verifyCitation(
      watchId: string,
      verifiedAt: string | undefined,
      signal: AbortSignal,
      statusBySource?: ReadonlyMap<SourceId, { readonly invalidatedAt?: string | null }>,
    ): Promise<
      | { readonly ok: true; readonly focus: Focus; readonly sources: readonly SourceId[] }
      | { readonly ok: false; readonly code: 'policy_off' | 'source_off_since' | 'unavailable'; readonly reason: string }
    > {
      const s = await settings();
      if (s.paused) {
        return { ok: false, code: 'policy_off', reason: 'Proactive mode is paused. Nothing was sent.' };
      }
      let p: Picture;
      try {
        p = await read(signal);
      } catch {
        signal.throwIfAborted();
        return { ok: false, code: 'unavailable', reason: 'The current watches could not be verified. Nothing was sent.' };
      }
      const f = p.open.find(entry => entry.id === watchId);
      if (!f) {
        return { ok: false, code: 'source_off_since', reason: 'The watch has stopped.' };
      }
      const required = derivedWatchSources(f);
      const disabled = required.find(source => !s.sources[source]);
      if (disabled) {
        return {
          ok: false,
          code: 'policy_off',
          reason: `The current Proactive settings turn off ${disabled}, which supports this watch. Nothing was sent.`,
        };
      }
      if (statusBySource) {
        const verifiedMs = verifiedAt ? Date.parse(verifiedAt) : Number.NaN;
        for (const source of required) {
          const invalidatedAt = statusBySource.get(source)?.invalidatedAt;
          if (invalidatedAt && Number.isFinite(verifiedMs) && verifiedMs <= Date.parse(invalidatedAt)) {
            return {
              ok: false,
              code: 'source_off_since',
              reason: `The ${source} source supporting this watch was switched off since verification. Nothing was sent.`,
            };
          }
        }
        for (const b of f.basis) {
          const invalidatedAt = statusBySource.get(b.source)?.invalidatedAt;
          if (invalidatedAt && Date.parse(b.verifiedAt) <= Date.parse(invalidatedAt)) {
            return {
              ok: false,
              code: 'source_off_since',
              reason: `The ${b.source} evidence supporting this watch was verified before that source was last switched off. Nothing was sent.`,
            };
          }
        }
      }
      return { ok: true, focus: f, sources: required };
    },
    async told(run: PiBrainRun, signal: AbortSignal) {
      const hasDerivedWatchCitation = run.sent.some(message =>
        message.eventRefs?.some(event => event.startsWith('watch:')),
      );
      if (!run.readChanges?.size && !hasDerivedWatchCitation) return;
      const s = await settings();
      if (s.paused || !s.sources.notes) return;
      const standingReference = (entry: Focus): string =>
        (entry.address ? discoveryAddress(entry.address)?.href : undefined) ?? picturePath;
      await mutate(signal, p => {
        const at = now().toISOString();
        for (const message of run.sent) {
          const refs = message.eventRefs ?? [];
          const recordedFindings = new Set<string>();
          for (const event of refs) {
            const feedLink = run.readChanges?.get(event);
            if (!feedLink || !s.sources.news) continue;
            const f = p.open.find(entry => entry.id === run.watchChanges?.find(e => e.id === event)?.detail.watchId);
            if (!f || !enabled(f, s.sources)) continue;
            f.lastTold = { at, message: message.messageId, event, link: feedLink, kind: 'finding' };
            recordedFindings.add(f.id);
          }
          for (const event of refs) {
            if (!event.startsWith('watch:')) continue;
            const watchId = event.slice('watch:'.length);
            if (recordedFindings.has(watchId)) continue;
            const f = p.open.find(entry => entry.id === watchId);
            if (f && enabled(f, s.sources)) {
              f.lastTold = { at, message: message.messageId, event, link: standingReference(f), kind: 'standing' };
            }
          }
        }
      });
    },
  };
}
export type WatchPicture = ReturnType<typeof createPicture>;
