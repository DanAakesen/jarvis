import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { isPiCall } from '../core/pi-authority.js';
import { publishSettingsChanged, readSettings, type SettingsStore } from '../core/settings.js';
import { ToolRefusal, type JarvisTool } from '../core/tool-registry.js';
import { about, isRecord, receiptName } from '../core/tool-receipt.js';
import { contentText } from './events/content.js';
import {
  declinedMatch, discoverReleaseFeed, fetchReleaseFeed, MAX_DECLINED_RELEASES, MAX_LIVE_RELEASE_WATCHES, MAX_RELEASE_WATCHES,
  normalizeReleaseWatches, releaseItemKey, releaseMarkerKey, releaseText, releaseWatchModes, RELEASE_WATCH_NAME_MAX,
  RELEASE_WATCH_REASON_MAX, type ReleaseFeedFetcher, type ReleaseWatch, type ReleaseWatchlist,
} from './release-watch.js';

const description = 'Jarvis keeps the list of product releases it watches for Dan; he never has to maintain it. The vault decides ' +
  'which products matter: his priorities note and the notes it points to. Use list to read it. When his priorities change, in the ' +
  'morning look, and in a conversation when he starts or stops using a product, use add with the product name, its home ' +
  'page, repository or feed address, a short reason it matters to him, and mode: live for products central to his daily work ' +
  `(at most ${MAX_LIVE_RELEASE_WATCHES}), morning for the rest (at most ${MAX_RELEASE_WATCHES} in all). The tool finds the release ` +
  'feed itself and saves only a working one; if it finds none, nothing is saved and the product cannot be watched yet. Use remove ' +
  'when a product no longer matters; when Dan asks to stop watching one, remove it in that conversation and it is never added back ' +
  'unless he asks for it again (then pass ownerAskedAgain). Confirm changes in one line from the result.';

const failureText: Record<string, string> = {
  blocked_address: 'That address is not a public https address.',
  no_feed: 'No RSS or Atom release feed was found from that address.',
  invalid_feed: 'That address does not return an RSS or Atom feed.',
  timeout: 'The site did not answer in time.',
  too_large: 'The feed is too large.',
  rate_limited: 'The site refused the request for now.',
  read_failed: 'The address could not be read.',
};

const modeText = (mode: unknown) => mode === 'live' ? 'pushed when they come out' : 'in the morning check-in';

async function currentList(store: SettingsStore): Promise<ReleaseWatchlist> {
  return (await readSettings(store)).releaseWatchlist;
}

/** The tool with an injectable fetcher, so tests never reach a real site. */
export function createReleaseWatchTool(options: { fetchFeed?: ReleaseFeedFetcher; now?: () => Date } = {}): JarvisTool {
  const fetchFeed = options.fetchFeed ?? fetchReleaseFeed;
  const now = options.now ?? (() => new Date());
  return {
    name: 'proactive_release_watch',
    description,
    sensitive: true,
    // Only the owner can bring back a product he stopped; a background look never can.
    wakeRefusal: (input) => (input?.ownerAskedAgain === true
      ? 'Only Dan can bring back a product he stopped watching, in Chat or Voice. Nothing was changed.' : undefined),
    receipt: {
      intent: (input) => `${input.operation === 'remove' ? 'stop watching' : 'watch'} releases of ${about('product', input.name)}`,
      changed: (result) => {
        const watch = isRecord(result.watch) ? result.watch : {};
        const name = receiptName(watch.name) ?? 'a product';
        const reason = receiptName(watch.reason, RELEASE_WATCH_REASON_MAX);
        if (result.status === 'saved') return `I started watching releases of "${name}", ${modeText(watch.mode)}${reason ? `: ${reason}` : ''}.`;
        if (result.status === 'updated') return `I now report releases of "${name}" ${modeText(watch.mode)}${reason ? `: ${reason}` : ''}.`;
        if (result.status === 'removed') return `I stopped watching releases of "${name}".`;
        return undefined;
      },
    },
    inputSchema: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: ['list', 'add', 'remove'] },
        name: { type: 'string', maxLength: RELEASE_WATCH_NAME_MAX, description: 'The product name. Required for add and remove.' },
        address: { type: 'string', maxLength: 300, description: 'Its https home page, repository or release feed address. Required for add.' },
        reason: { type: 'string', maxLength: RELEASE_WATCH_REASON_MAX, description: 'Why it matters to Dan, in one short sentence. Required for add.' },
        mode: { type: 'string', enum: [...releaseWatchModes], description: 'live or morning. Defaults to live.' },
        ownerAskedAgain: { type: 'boolean', description: 'Only when Dan himself asks again to watch a product he had stopped.' },
      },
      required: ['operation'],
      additionalProperties: false,
    },
    async execute(raw, request, signal) {
      if (!isPiCall(request)) throw new ToolRefusal('Release watches are kept by Jarvis.');
      const store = request.server.settingsStore;
      if (!store) throw new ToolRefusal('Release watches are unavailable.');
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ToolRefusal('Choose list, add or remove.');
      const input = raw as Record<string, unknown>;
      signal.throwIfAborted();
      if (input.operation === 'list') {
        if (Object.keys(input).length !== 1) throw new ToolRefusal('List only takes the operation field.');
        const { watches, declined } = await currentList(store);
        return { watches, stoppedByDan: declined.map(entry => entry.name), limits: { total: MAX_RELEASE_WATCHES, live: MAX_LIVE_RELEASE_WATCHES } };
      }
      const name = releaseText(input.name, RELEASE_WATCH_NAME_MAX);
      if (!name) throw new ToolRefusal(`Give the product name, at most ${RELEASE_WATCH_NAME_MAX} characters.`);
      if (input.operation === 'remove') return remove(store, request, name);
      if (input.operation !== 'add') throw new ToolRefusal('Choose list, add or remove.');
      return add(store, request, input, name, signal);
    },
  };

  async function remove(store: SettingsStore, request: FastifyRequest, name: string) {
    const { watches, declined } = await currentList(store);
    const target = watches.find(watch => watch.name.toLowerCase() === name.toLowerCase());
    // Dan's own "stop watching" sticks: it is stored, and add refuses the product from then on. A background look only removes.
    const byOwner = request.jarvisPi === 'turn';
    const nextDeclined = byOwner && !declinedMatch(declined, name, target?.feedUrl)
      ? [...declined, { name, ...(target ? { feedUrl: target.feedUrl } : {}), at: now().toISOString() }].slice(-MAX_DECLINED_RELEASES)
      : declined;
    if (!target && nextDeclined === declined) return { status: 'not_found', watches: watches.map(watch => watch.name) };
    await store.write({ releaseWatchlist: { watches: watches.filter(watch => watch !== target), declined: nextDeclined } });
    publishSettingsChanged(request.server);
    return { status: target ? 'removed' : 'not_found', ...(target ? { watch: target } : {}), ...(byOwner ? { neverAddedBackUnlessDanAsks: true } : {}) };
  }

  async function add(store: SettingsStore, request: FastifyRequest, input: Record<string, unknown>, name: string, signal: AbortSignal) {
    const reason = releaseText(input.reason, RELEASE_WATCH_REASON_MAX);
    if (!reason) throw new ToolRefusal(`Give a short reason it matters to Dan, at most ${RELEASE_WATCH_REASON_MAX} characters.`);
    const wanted = input.mode ?? 'live';
    if (!(releaseWatchModes as readonly unknown[]).includes(wanted)) throw new ToolRefusal('Mode is live or morning.');
    if (typeof input.address !== 'string') throw new ToolRefusal('Give the product\'s https home page, repository or feed address.');
    const byOwner = request.jarvisPi === 'turn';
    const ownerAskedAgain = byOwner && input.ownerAskedAgain === true;

    const before = await currentList(store);
    const stopped = declinedMatch(before.declined, name);
    if (stopped && !ownerAskedAgain) {
      throw new ToolRefusal(`Dan asked to stop watching "${stopped.name}". It is not added back unless he asks for it again himself. Nothing was changed.`);
    }
    const sameName = before.watches.find(watch => watch.name.toLowerCase() === name.toLowerCase());
    if (sameName) return update(store, request, before, sameName, wanted as ReleaseWatch['mode'], reason);
    if (before.watches.length >= MAX_RELEASE_WATCHES) {
      throw new ToolRefusal(`The release list is full (${MAX_RELEASE_WATCHES}). Remove a product that matters less first. Nothing was changed.`);
    }

    // Never claim a watch that cannot work: the feed must be found and read now, under the same rules the poller uses.
    const found = await discoverReleaseFeed(input.address, fetchFeed, signal, now());
    if ('failure' in found) {
      throw new ToolRefusal(`${failureText[found.failure] ?? failureText.read_failed} Nothing was saved: "${name}" cannot be watched yet.`);
    }
    const latest = await currentList(store);
    const sameFeed = latest.watches.find(watch => watch.feedUrl === found.feedUrl);
    if (sameFeed) return { status: 'already_exists', watch: sameFeed };
    const feedStopped = declinedMatch(latest.declined, name, found.feedUrl);
    if (feedStopped && !ownerAskedAgain) {
      throw new ToolRefusal(`Dan asked to stop watching "${feedStopped.name}", which uses this feed. Nothing was changed.`);
    }
    const liveFull = wanted === 'live' && latest.watches.filter(watch => watch.mode === 'live').length >= MAX_LIVE_RELEASE_WATCHES;
    const watch: ReleaseWatch = {
      id: randomUUID(), name, feedUrl: found.feedUrl, mode: liveFull ? 'morning' : wanted as ReleaseWatch['mode'],
      addedBy: byOwner ? 'owner' : 'jarvis', reason,
    };
    const watches = normalizeReleaseWatches([...latest.watches, watch]);
    if (!watches) throw new ToolRefusal('This product could not be saved. Nothing was changed.');
    const declined = ownerAskedAgain ? latest.declined.filter(entry => entry !== declinedMatch(latest.declined, name, found.feedUrl)) : latest.declined;
    // What the feed shows now is the baseline: only releases after this moment are reported.
    await store.writeInternal?.(releaseMarkerKey(watch.id), JSON.stringify({ seen: found.items.map(releaseItemKey) }));
    await store.write({ releaseWatchlist: { watches, declined } });
    publishSettingsChanged(request.server);
    const newest = found.items[0];
    const latestRelease = newest ? contentText(newest.title.replace(/<[^>]*>/gu, ' '), 160) : undefined;
    return {
      status: 'saved', watch,
      ...(liveFull ? { note: `The live list is full (${MAX_LIVE_RELEASE_WATCHES}), so its releases come in the morning check-in.` } : {}),
      ...(latestRelease ? { latestRelease, latestReleaseAt: newest!.publishedAt.toISOString() } : {}),
    };
  }

  async function update(
    store: SettingsStore, request: FastifyRequest, list: ReleaseWatchlist, existing: ReleaseWatch, mode: ReleaseWatch['mode'], reason: string,
  ) {
    const liveFull = mode === 'live' && existing.mode !== 'live' &&
      list.watches.filter(watch => watch.mode === 'live').length >= MAX_LIVE_RELEASE_WATCHES;
    const next: ReleaseWatch = { ...existing, mode: liveFull ? existing.mode : mode, reason };
    if (next.mode === existing.mode && next.reason === existing.reason) {
      return { status: 'already_exists', watch: existing, ...(liveFull ? { note: 'The live list is full.' } : {}) };
    }
    const watches = normalizeReleaseWatches(list.watches.map(watch => watch.id === existing.id ? next : watch));
    if (!watches) throw new ToolRefusal('This product could not be updated. Nothing was changed.');
    await store.write({ releaseWatchlist: { watches } });
    publishSettingsChanged(request.server);
    return { status: 'updated', watch: next, ...(liveFull ? { note: `The live list is full (${MAX_LIVE_RELEASE_WATCHES}).` } : {}) };
  }
}

export const proactiveReleaseWatchTool = createReleaseWatchTool();
