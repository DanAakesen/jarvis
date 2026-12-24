import { randomUUID } from 'node:crypto';
import {
  appleMapsQuerySchema, isAppleMapsQuery, type AppleMapsQuery, type AppleMapsSearch, type AppleMapsViewData, type GeneratedView,
} from '@jarvis/contracts';
import type { FastifyRequest } from 'fastify';
import { finalizeChatBlock, VoiceWindowArchiveFailure } from './chat-blocks.js';
import { chatTravel, leaveBy } from './chat-travel.js';
import { appleMapsLink, appleMapsMatchSummary, appleMapsWords } from './tool-calls.js';
import { ToolFailure, ToolRefusal, type JarvisTool } from './tool-registry.js';
import { windowsTurn } from './windows-origin.js';
import type { AppleMapsReceipt } from './workspace-commands.js';

interface MapPresentation {
  presentation: string;
  cardDisplay?: 'attached' | 'displayed' | 'displayed_archive_unconfirmed' | 'unconfirmed';
}

async function present(data: AppleMapsViewData, receipt: AppleMapsReceipt, voice: boolean, request: FastifyRequest, signal: AbortSignal): Promise<MapPresentation> {
  const app = request.server;
  const title = 'Apple Maps';
  const status = receipt.reason ? 'partial' : 'complete';
  const view: GeneratedView = { version: 1, renderer: 'map', title, data, source: { id: 'now', status } };
  if (voice) {
    const delivery = await app.workspaceCommands.execute(app.ownerObjectId, {
      operation: 'create', target: 'phone', commandId: randomUUID(), viewId: `map-${data.lookupId}`, view,
    }, signal);
    if (delivery === 'chat') return { presentation: 'Map saved in Chat.', cardDisplay: 'attached' };
    return { presentation: 'Map shown on the phone.', cardDisplay: 'displayed' };
  }
  const messageId = request.headers['x-jarvis-message-id'] ?? request.jarvisMemorySourceMessageId;
  const sessionId = typeof messageId === 'string' ? await app.conversationStore?.getMessageSessionId?.(messageId) : null;
  if (!sessionId || (await app.conversationStore?.getSession(sessionId))?.channel !== 'chat') return { presentation: 'No typed reply to attach a map to.' };
  const block = finalizeChatBlock({ version: 1, type: 'view', title, data: { view },
    source: { label: 'Apple Maps', status, ...(status === 'partial' ? { reason: 'The iPhone returned a partial result.' } : {}) },
    summary: appleMapsMatchSummary(receipt),
  });
  return app.chatBlocks.add(sessionId, block, Date.now(), typeof messageId === 'string' ? messageId : undefined)
    ? { presentation: 'Map attached to the reply. Display on the iPhone is unconfirmed.', cardDisplay: 'attached' }
    : { presentation: 'This reply already has its maximum number of cards.' };
}

/**
 * Lookups that need the iPhone: its location (no origin for a route), its MapKit ranking (nearby, nearest), a choice from one of
 * its lookups, or a place search around a starting address. Everything else can be answered by the Apple Maps Server API.
 */
function needsIphone(input: AppleMapsQuery): boolean {
  if (!('query' in input)) return true;
  return input.nearby !== undefined || input.nearest === true || (input.searchOnly === true) === (input.origin !== undefined);
}

export const deviceOnlyRefusal = 'This lookup needs the iPhone (its current location or nearby ranking), and no iPhone with Jarvis open is connected. ' +
  'Give a starting address for a route, or search for a named place with searchOnly.';

async function serverLookup(input: AppleMapsSearch, request: FastifyRequest, signal: AbortSignal) {
  const maps = request.server.appleMapsServer!;
  if (input.searchOnly) {
    const places = await maps.search(input.query, signal);
    if (!places.length) return { source: 'server' as const, matches: 0, reason: 'no_matches' as const, presentation: 'No places to show.' };
    const mapsUrl = places.length === 1 ? places[0]!.mapsUrl : `https://maps.apple.com/search?${new URLSearchParams({ query: input.query })}`;
    return { source: 'server' as const, matches: places.length, places, mapsUrl, presentation: 'Open the place in Apple Maps with mapsUrl.' };
  }
  const found = await maps.route({
    origin: input.origin!, destination: input.query,
    ...(input.mode ? { mode: input.mode } : {}), ...(input.arriveBy ? { arriveBy: input.arriveBy } : {}),
    ...(input.bufferMinutes !== undefined ? { bufferMinutes: input.bufferMinutes } : {}),
  }, signal);
  if (!found) return { source: 'server' as const, matches: 0, reason: 'no_matches' as const, presentation: 'No route to show.' };
  chatTravel.getStore()?.lookups.set(randomUUID(), { search: input, seconds: found.route.durationSeconds,
    ...(found.route.to.address ? { address: found.route.to.address } : {}),
    ...(found.route.leaveBy ? { departure: found.route.leaveBy } : {}) });
  return { source: 'server' as const, matches: 1, ...found, presentation: 'Open the route in Apple Maps with mapsUrl.' };
}

export const appleMapsTool: JarvisTool = {
  name: 'apple_maps',
  description: [
    'Find a place, nearby business, route or travel time in Apple Maps. Use it first for any route, travel time, distance, nearby place or address question, before answering from general knowledge.',
    'For near me or my current location, omit origin. Let the iPhone acquire its location. Only pass origin when the user gives a starting place; never fill it from a last-reported city.',
    'For the nearest named business use nearest=true and the brand alone, including after an empty nearby search. The iPhone ranks MapKit matches by straight-line distance.',
    'For a nearby named shop use nearby=name and the brand alone; for a nearby category use nearby=category and the category. Include the checked radius only when returned.',
    'Use searchOnly for an unrestricted place lookup. For directions send a destination, driving or walking mode, and optional arriveBy and bufferMinutes. For a choice send lookupId and one-based ordinal.',
    'Report the origin source only when returned. For needs_origin on a current-location request, suggest enabling Precise Location for Jarvis or using a starting address. For a manual origin, ask for the full starting address.',
    'A route with an origin, or a searchOnly lookup without one, can be answered by the Jarvis server without an iPhone when it has an Apple Maps key (source server): it returns the route distance, duration and leaveBy, or up to three places, with mapsUrl. Give those facts and always the mapsUrl link that opens Apple Maps.',
    'For source iphone, the result carries the place name and address the shown card has, and route times when computed. The phone shows the map and does not read it out, so tell Dan those facts.',
  ].join(' '),
  inputSchema: appleMapsQuerySchema,
  sensitive: true,
  execution: { defaultEffect: 'read' },
  validateInput: isAppleMapsQuery,
  // The lookup's own receipt says what was found and whether the card was shown, so it can speak for the call when no reply was written.
  // Voice hears the words alone; Chat adds the link that opens a server lookup in Apple Maps.
  readout: (result, _input, language) => appleMapsWords(result, language ?? 'en'),
  readoutLink: (result, _input, language) => appleMapsLink(result, language ?? 'en'),
  async execute(input, request, signal) {
    if (!isAppleMapsQuery(input)) throw new ToolRefusal('Give a destination or place to search for, and optional origin, mode, arrival time or buffer.');
    const voice = request.jarvisPi === 'turn' && request.headers['x-jarvis-pi-channel'] === 'voice';
    const owner = request.server.ownerObjectId;
    if (request.server.appleMapsServer && 'query' in input) {
      const iphone = request.server.workspaceCommands.hasAppleMapsPhone(owner);
      // With an Apple Maps iPhone connected, Voice keeps it (map on the phone), and so does a Chat turn without a
      // Windows origin, so the iPhone's map card stays. Chat turns carry no client marker, so a web Chat turn takes this path too.
      // Windows turns and background wakes use the server.
      const keepIphone = iphone && request.jarvisPi !== 'wake' && (voice || windowsTurn.getStore() === undefined);
      if (!needsIphone(input) && !keepIphone) return serverLookup(input, request, signal);
      if (!iphone) throw new ToolRefusal(deviceOnlyRefusal);
    }
    const { lookupId, ...receipt } = await request.server.workspaceCommands.appleMaps(owner, input, signal);
    if ('nearby' in input && input.nearby && receipt.matches > 0 && !receipt.nearbyRadiusMeters) {
      throw new ToolRefusal('The iPhone did not verify that these places are nearby.');
    }
    if ('nearest' in input && input.nearest && receipt.matches > 0 && !receipt.nearest) {
      throw new ToolRefusal('The iPhone could not verify which matching business was closest.');
    }
    let display: MapPresentation = { presentation: 'No places to show.' };
    const turn = chatTravel.getStore();
    const search = 'query' in input ? input : turn?.lookups.get(input.lookupId)?.search;
    const places: { ordinal: number; name: string; address?: string }[] = [];
    const routes: { ordinal: number; mode?: string; durationSeconds: number; arriveBy?: string; leaveBy?: string }[] = [];
    let detailsUnconfirmed = false;
    if (receipt.matches > 0) {
      if (turn) {
        // Only this lookup's own upload, by ordinal. Names and addresses go to PI only beside the card that shows them, and the
        // turn keeps none of them: a later check rereads the phone's temporary card. No picture or coordinates.
        const shared = await request.server.mapPlaces(lookupId, signal);
        const card = shared?.length === receipt.matches ? shared : undefined;
        detailsUnconfirmed = !card;
        for (const [index, place] of card?.entries() ?? []) {
          places.push({ ordinal: index + 1, name: place.name, ...(place.address.trim() ? { address: place.address } : {}) });
          const durationSeconds = place.travelSeconds;
          if (search?.searchOnly || durationSeconds === undefined) continue;
          // A choice from an earlier turn's lookup has no search here, so its mode is not claimed.
          routes.push({ ordinal: index + 1, ...(search ? { mode: search.mode ?? 'driving' } : {}), durationSeconds,
            ...(search?.arriveBy ? { arriveBy: search.arriveBy, leaveBy: leaveBy(Date.parse(search.arriveBy), durationSeconds, search.bufferMinutes) } : {}) });
        }
        if (search) turn.lookups.set(lookupId, { search, ...(card?.length === 1 && routes[0] ? { seconds: routes[0].durationSeconds } : {}) });
      }
      try {
        display = await present({ lookupId, ...('query' in input ? { request: input } : {}) }, receipt, voice, request, signal);
      } catch (error) {
        if (error instanceof VoiceWindowArchiveFailure) display = { presentation: error.message, cardDisplay: 'displayed_archive_unconfirmed' };
        else if (error instanceof ToolFailure && error.outcomeUnknown) display = { presentation: 'Display on the iPhone is unconfirmed.', cardDisplay: 'unconfirmed' };
        else display = { presentation: 'The map could not be shown.' };
      }
    }
    const [place] = places;
    const shown = display.cardDisplay !== undefined && display.cardDisplay !== 'unconfirmed';
    return { source: 'iphone', ...receipt, ...(receipt.matches > 1 ? { lookupId } : {}), ...display,
      ...(shown && places.length ? receipt.matches === 1 ? { place: { name: place!.name, ...(place!.address ? { address: place!.address } : {}) } } : { places } : {}),
      ...(routes.length ? receipt.matches === 1 ? { route: routes[0] } : { routes } : {}),
      ...(detailsUnconfirmed ? { details: 'The phone has not shared the place or timing yet. Do not guess them.' } : {}) };
  },
};
