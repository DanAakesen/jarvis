import { randomUUID } from 'node:crypto';
import {
  appleMapsQuerySchema, isAppleMapsQuery, type AppleMapsQuery, type AppleMapsSearch, type AppleMapsViewData, type GeneratedView,
} from '@jarvis/contracts';
import type { FastifyRequest } from 'fastify';
import { finalizeChatBlock, VoiceWindowArchiveFailure } from './chat-blocks.js';
import { phoneTurn } from './phone-origin.js';
import { appleMapsMatchSummary } from './tool-calls.js';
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
  return app.chatBlocks.add(sessionId, block)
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

export const nonPhoneDeviceOnlyRefusal = 'This turn is not from the iPhone, so Apple Maps will not run on the phone ' +
  '(current location, nearby or nearest ranking, and phone choices need an iPhone turn). ' +
  'Give a starting address for a route, or search for a named place with searchOnly.';

export const nonPhoneServerUnavailableRefusal = 'This turn is not from the iPhone, so Apple Maps will not open on the phone, ' +
  'and Apple Maps on the server is not configured.';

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
    'For source iphone, the iPhone renders the map and speaks Voice results locally. Report only the receipt.',
  ].join(' '),
  inputSchema: appleMapsQuerySchema,
  sensitive: true,
  execution: { defaultEffect: 'read' },
  validateInput: isAppleMapsQuery,
  async execute(input, request, signal) {
    if (!isAppleMapsQuery(input)) throw new ToolRefusal('Give a destination or place to search for, and optional origin, mode, arrival time or buffer.');
    const voice = request.jarvisPi === 'turn' && request.headers['x-jarvis-pi-channel'] === 'voice';
    const owner = request.server.ownerObjectId;
    const fromWindows = windowsTurn.getStore()?.ownerId === owner;
    const fromPhone = phoneTurn.getStore()?.ownerId === owner ? phoneTurn.getStore() : undefined;
    const allowIphone = request.jarvisPi !== 'wake' && !fromWindows;
    // Windows Chat/Voice turns and background wakes never open Maps on the phone: use the server API when it can answer,
    // otherwise refuse cleanly without falling through to a connected iPhone.
    if (!allowIphone) {
      if (!request.server.appleMapsServer) throw new ToolRefusal(nonPhoneServerUnavailableRefusal);
      if ('query' in input && !needsIphone(input)) return serverLookup(input, request, signal);
      throw new ToolRefusal(nonPhoneDeviceOnlyRefusal);
    }
    if (request.server.appleMapsServer && 'query' in input) {
      // Turns with phoneOrigin pin to that originating iPhone; turns with neither Windows nor phone origin (installed iPhone
      // builds and non-Windows Voice) keep today's iPhone behaviour when an Apple Maps phone is connected.
      const iphone = request.server.workspaceCommands.hasAppleMapsPhone(owner, fromPhone?.sessionId);
      if (!iphone) {
        if (!needsIphone(input)) return serverLookup(input, request, signal);
        throw new ToolRefusal(deviceOnlyRefusal);
      }
    }
    const { lookupId, ...receipt } = await request.server.workspaceCommands.appleMaps(owner, input, voice, signal);
    if ('nearby' in input && input.nearby && receipt.matches > 0 && !receipt.nearbyRadiusMeters) {
      throw new ToolRefusal('The iPhone did not verify that these places are nearby.');
    }
    if ('nearest' in input && input.nearest && receipt.matches > 0 && !receipt.nearest) {
      throw new ToolRefusal('The iPhone could not verify which matching business was closest.');
    }
    let display: MapPresentation = { presentation: 'No places to show.' };
    if (receipt.matches > 0) {
      try {
        display = await present({ lookupId, ...('query' in input ? { request: input } : {}) }, receipt, voice, request, signal);
      } catch (error) {
        if (error instanceof VoiceWindowArchiveFailure) display = { presentation: error.message, cardDisplay: 'displayed_archive_unconfirmed' };
        else if (error instanceof ToolFailure && error.outcomeUnknown) display = { presentation: 'Display on the iPhone is unconfirmed.', cardDisplay: 'unconfirmed' };
        else display = { presentation: 'The map could not be shown.' };
      }
    }
    return { source: 'iphone', ...receipt, ...(receipt.matches > 1 ? { lookupId } : {}), ...display };
  },
};
