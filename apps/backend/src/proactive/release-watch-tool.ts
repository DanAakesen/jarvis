import { randomUUID } from 'node:crypto';
import type { ConversationMessage } from '../core/conversation-store.js';
import { readAttachedOwnerMessage } from '../core/owner-message.js';
import { isPiCall } from '../core/pi-authority.js';
import { publishSettingsChanged, readReleaseWatchlist, ReleaseListConflict, type SettingsStore } from '../core/settings.js';
import { ToolRefusal, type JarvisTool } from '../core/tool-registry.js';
import { about, isRecord, receiptName } from '../core/tool-receipt.js';
import { contentText } from './events/content.js';
import {
  matchesDecline, discoveryAddress, discoverReleaseFeed, fetchReleaseFeed, MAX_DECLINED_RELEASES, MAX_LIVE_RELEASE_WATCHES, MAX_RELEASE_WATCHES,
  normalizeReleaseWatches, releaseBaseline, releaseMarkerKey, releaseText, releaseWatchModes, RELEASE_WATCH_NAME_MAX,
  RELEASE_WATCH_REASON_MAX, type DiscoveredReleaseFeed, type ReleaseFeedFetcher, type ReleaseWatch, type ReleaseWatchlist,
} from './release-watch.js';

const description = 'Jarvis keeps the list of product releases it watches for Dan; he never has to maintain it. The vault decides ' +
  'which products matter: his priorities note and the notes it points to. Use list to read it. When his priorities change, in the ' +
  'morning look, and in a conversation when he starts or stops using a product, use add with the product name, its home ' +
  'page (bare https domain or www) or GitHub repository (https://github.com/owner/repository), a short reason it matters to him, and mode: live for products central to his daily work ' +
  `(at most ${MAX_LIVE_RELEASE_WATCHES}), morning for the rest (at most ${MAX_RELEASE_WATCHES} in all). The tool finds the release ` +
  'feed itself and saves only a working one; if it finds none, nothing is saved and the product cannot be watched yet. Use remove ' +
  'when a product no longer matters; when Dan asks to stop watching one, remove it in that conversation and it is never added back ' +
  'unless he names it again and asks to restore it. Confirm changes in one line from the result.';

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
  const list = await readReleaseWatchlist(store);
  if (!list) throw new ToolRefusal('The stored release watches or declines are unreadable. Nothing was changed.');
  return list;
}

// Check every match. A new alias for a stopped feed still requires the original product's name.
function remainingDeclines(declined: ReleaseWatchlist['declined'], name: string, feedUrl?: string, owner?: ConversationMessage) {
  return declined.filter(entry => {
    if (!matchesDecline(entry, name, feedUrl)) return true;
    const literal = entry.name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    // Legacy declines predate the message ID. Only a strictly later stored timestamp can restore those.
    const later = owner && (entry.messageId ? BigInt(owner.id) > BigInt(entry.messageId) : owner.at.getTime() > Date.parse(entry.at));
    if (!later || !new RegExp(`(?<![\\p{L}\\p{N}_])${literal}(?![\\p{L}\\p{N}_])`, 'iu').test(owner.text)) {
      throw new ToolRefusal(`"${entry.name}" was stopped and is not added back unless the owner names it again. Nothing was changed.`);
    }
    return false;
  });
}

/** The tool with an injectable fetcher, so tests never reach a real site. */
export function createReleaseWatchTool(options: { fetchFeed?: ReleaseFeedFetcher; now?: () => Date } = {}): JarvisTool {
  const fetchFeed = options.fetchFeed ?? fetchReleaseFeed;
  const now = options.now ?? (() => new Date());
  return {
    name: 'proactive_release_watch',
    description,
    sensitive: true,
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
        address: { type: 'string', maxLength: 300, description: 'Bare https site or GitHub repository (owner/repository). Required for add.' },
        reason: { type: 'string', maxLength: RELEASE_WATCH_REASON_MAX, description: 'Why it matters to Dan, in one short sentence. Required for add.' },
        mode: { type: 'string', enum: [...releaseWatchModes], description: 'live or morning. Defaults to live.' },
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
      if (request.jarvisPi === 'wake' && request.headers['x-jarvis-release-review'] !== 'true') {
        throw new ToolRefusal('Release watches can change only during a priorities review, morning check-in or owner conversation.');
      }
      const byOwner = request.jarvisPi === 'turn';
      const ownerMessage = byOwner ? await readAttachedOwnerMessage(request, signal) : undefined;
      if (byOwner && !ownerMessage) throw new ToolRefusal('The current owner message is unavailable. Nothing was changed.');
      const removing = input.operation === 'remove';
      if (!removing && input.operation !== 'add') throw new ToolRefusal('Choose list, add or remove.');
      const reason = releaseText(input.reason, RELEASE_WATCH_REASON_MAX);
      const wanted = input.mode ?? 'live';
      if (!removing) {
        if (!reason) throw new ToolRefusal(`Give a short reason, at most ${RELEASE_WATCH_REASON_MAX} characters.`);
        if (!(releaseWatchModes as readonly unknown[]).includes(wanted)) throw new ToolRefusal('Mode is live or morning.');
        if (typeof input.address !== 'string' || !discoveryAddress(input.address)) {
          throw new ToolRefusal('Use a bare https site or GitHub repository. Nothing was saved.');
        }
      }

      // Recompute the entire mutation after a conflict. Discovery is read-only and runs at most once.
      let found: DiscoveredReleaseFeed | undefined;
      for (let attempt = 0; attempt < 3; attempt++) {
        signal.throwIfAborted();
        const expected = await currentList(store);
        const { watches, declined } = expected;
        const target = watches.find(watch => watch.name.toLowerCase() === name.toLowerCase());
        const save = async (list: ReleaseWatchlist, baseline?: { key: string; value: string }) => {
          signal.throwIfAborted();
          await store.write({ releaseWatchlist: list }, undefined, undefined, undefined, { expected, ...(baseline ? { baseline } : {}) });
          publishSettingsChanged(request.server);
        };
        try {
          if (removing) {
            const stopped = declined.find(entry => matchesDecline(entry, name, target?.feedUrl));
            if (!target && !ownerMessage) return { status: 'not_found', watches: watches.map(watch => watch.name) };
            let nextDeclines = declined;
            if (ownerMessage && (!stopped?.messageId || BigInt(ownerMessage.id) > BigInt(stopped.messageId))) {
              if (!stopped && declined.length >= MAX_DECLINED_RELEASES) {
                throw new ToolRefusal('The stopped list is full. Nothing was changed.');
              }
              // Repeating a stop also moves the boundary. An older in-flight turn can never move it back.
              const decline = { name, ...(target ? { feedUrl: target.feedUrl } : {}), ...stopped,
                at: now().toISOString(), messageId: ownerMessage.id };
              nextDeclines = [...declined.filter(entry => entry !== stopped), decline];
            }
            if (target || nextDeclines !== declined) {
              await save({ watches: watches.filter(watch => watch !== target), declined: nextDeclines });
            }
            return { status: target ? 'removed' : 'not_found', ...(target ? { watch: target } : {}), ...(byOwner ? { neverAddedBackUnlessDanAsks: true } : {}) };
          }

          if (!target && !found) remainingDeclines(declined, name, undefined, ownerMessage);
          if (!target && watches.length >= MAX_RELEASE_WATCHES) throw new ToolRefusal('The release list is full. Nothing was changed.');
          if (!target) {
            const result = found ?? await discoverReleaseFeed(input.address as string, fetchFeed, signal, now());
            if ('failure' in result) {
              throw new ToolRefusal(`${failureText[result.failure] ?? failureText.read_failed} Nothing was saved: "${name}" cannot be watched yet.`);
            }
            found = result;
            const duplicate = watches.find(watch => watch.feedUrl === result.feedUrl);
            if (duplicate) return { status: 'already_exists', watch: duplicate };
          }
          const liveFull = wanted === 'live' && target?.mode !== 'live' &&
            watches.filter(watch => watch.mode === 'live').length >= MAX_LIVE_RELEASE_WATCHES;
          const watch: ReleaseWatch = {
            ...(target ?? { id: randomUUID(), name, feedUrl: found!.feedUrl, addedBy: byOwner ? 'owner' : 'jarvis' }),
            mode: liveFull ? 'morning' : wanted as ReleaseWatch['mode'], reason: reason!,
          };
          const note = liveFull ? { note: 'The live list is full, so releases come in the morning check-in.' } : {};
          if (target && target.mode === watch.mode && target.reason === watch.reason) return { status: 'already_exists', watch, ...note };
          const next = normalizeReleaseWatches(target ? watches.map(item => item === target ? watch : item) : [...watches, watch]);
          if (!next) throw new ToolRefusal('This product could not be saved. Nothing was changed.');
          await save({ watches: next, declined: remainingDeclines(declined, name, watch.feedUrl, ownerMessage) }, target ? undefined : {
            key: releaseMarkerKey(watch.id), value: JSON.stringify(releaseBaseline(found!.items, now())),
          });
          if (target) return { status: 'updated', watch, ...note };
          const newest = found!.items[0]!;
          return { status: 'saved', watch, ...note, latestRelease: contentText(newest.title.replace(/<[^>]*>/gu, ' '), 160),
            latestReleaseAt: newest.publishedAt.toISOString() };
        } catch (error) {
          if (!(error instanceof ReleaseListConflict)) throw error;
        }
      }
      throw new ToolRefusal('The release list changed during this update. Please retry.');
    },
  };
}

export const proactiveReleaseWatchTool = createReleaseWatchTool();
