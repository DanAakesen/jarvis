import { AsyncLocalStorage } from 'node:async_hooks';
import type { AppleMapsSearch } from '@jarvis/contracts';
import type { FastifyInstance } from 'fastify';

/** Only shared by calls on one live PI Chat grant. No location data goes into the tool audit. */
export class ChatTravel {
  readonly placed = new Map<string, { location: string; arrival: number }>();
  readonly lookups = new Map<string, { search: AppleMapsSearch; seconds?: number; departure?: string; address?: string }>();

  async place(app: FastifyInstance, sessionId: string, eventId: string, location: string, start: Date) {
    this.placed.set(eventId, { location, arrival: start.getTime() });
    // A lookup for the right time alone cannot identify the destination. Check late uploads too.
    const sameArrival = (search: AppleMapsSearch) => search.arriveBy && Date.parse(search.arriveBy) === start.getTime();
    for (const [id, lookup] of [...this.lookups].reverse()) {
      const { search } = lookup;
      if (search.searchOnly || search.mode === 'walking' || !sameArrival(search)) continue;
      const samePlace = [search.query, lookup.address].some(text => text?.trim().toLowerCase() === location.toLowerCase());
      let seconds = samePlace ? lookup.seconds : undefined;
      if (seconds === undefined) {
        const times = await app.mapTravelSeconds(id, undefined, samePlace ? undefined : location);
        if (times?.length === 1) seconds = times[0];
      }
      if (!seconds) continue;
      const superseded = new Set<string>();
      for (const [other, candidate] of this.lookups) {
        if (other !== id && (candidate.search.arriveBy ? sameArrival(candidate.search) : !candidate.seconds)) superseded.add(other);
      }
      app.chatBlocks.discardMaps(sessionId, superseded);
      return {
        toEventId: eventId, to: location.slice(0, 200), summary: 'Drive to ' + location.slice(0, 180) + ' (estimate)',
        startDateTime: lookup.departure ?? leaveBy(start.getTime(), seconds, search.bufferMinutes), endDateTime: start.toISOString(),
      };
    }
    return undefined;
  }
}

export const chatTravel = new AsyncLocalStorage<ChatTravel | undefined>();

export function leaveBy(arrival: number, seconds: number, buffer = 0) {
  return new Date(arrival - seconds * 1000 - buffer * 60_000).toISOString();
}
