import { randomUUID } from 'node:crypto';
import {
  appleMapsQuerySchema, isAppleMapsQuery, type AppleMapsViewData, type GeneratedView,
} from '@jarvis/contracts';
import type { FastifyRequest } from 'fastify';
import { finalizeChatBlock, VoiceWindowArchiveFailure } from './chat-blocks.js';
import { appleMapsMatchSummary } from './tool-calls.js';
import { ToolFailure, ToolRefusal, type JarvisTool } from './tool-registry.js';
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

export const appleMapsTool: JarvisTool = {
  name: 'apple_maps',
  description: [
    'Find a place, nearby business, route or travel time in Apple Maps on the connected iPhone.',
    'For near me or my current location, omit origin. Let the iPhone acquire its location. Only pass origin when the user gives a starting place; never fill it from a last-reported city.',
    'For the nearest named business use nearest=true and the brand alone, including after an empty nearby search. The iPhone ranks MapKit matches by straight-line distance.',
    'For a nearby named shop use nearby=name and the brand alone; for a nearby category use nearby=category and the category. Include the checked radius only when returned.',
    'Use searchOnly for an unrestricted place lookup. For directions send a destination, driving or walking mode, and optional arriveBy and bufferMinutes. For a choice send lookupId and one-based ordinal.',
    'Report the origin source only when returned. For needs_origin on a current-location request, suggest enabling Precise Location for Jarvis or using a starting address. For a manual origin, ask for the full starting address.',
    'The iPhone renders the map and speaks Voice results locally. Report only the receipt.',
  ].join(' '),
  inputSchema: appleMapsQuerySchema,
  sensitive: true,
  execution: { defaultEffect: 'read' },
  validateInput: isAppleMapsQuery,
  async execute(input, request, signal) {
    if (!isAppleMapsQuery(input)) throw new ToolRefusal('Give a destination or place to search for, and optional origin, mode, arrival time or buffer.');
    const voice = request.jarvisPi === 'turn' && request.headers['x-jarvis-pi-channel'] === 'voice';
    const { lookupId, ...receipt } = await request.server.workspaceCommands.appleMaps(request.server.ownerObjectId, input, voice, signal);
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
    return { ...receipt, ...(receipt.matches > 1 ? { lookupId } : {}), ...display };
  },
};
