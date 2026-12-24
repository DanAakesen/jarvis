import { AsyncLocalStorage } from 'node:async_hooks';
import type { AppleMapsSearch } from '@jarvis/contracts';
import type { FastifyInstance } from 'fastify';

/** One lookup of this turn. Only a server route keeps its resolved address; a phone lookup's places stay on its temporary card. */
export interface TurnLookup { search: AppleMapsSearch; seconds?: number; departure?: string; address?: string }

const same = (left: string | undefined, right: string) => left !== undefined && left.trim().toLowerCase() === right.trim().toLowerCase();

/** Only shared by calls on one live PI Chat or Voice grant. No location data goes into the tool audit. */
export class ChatTravel {
  readonly placed = new Map<string, { location: string; arrival: number }>();
  readonly lookups = new Map<string, TurnLookup>();

  /** The driving seconds of one lookup to `destination`, checking a late phone upload too. */
  private async drive(app: FastifyInstance, id: string, lookup: TurnLookup, destination: string) {
    const { search } = lookup;
    if (search.searchOnly || search.mode === 'walking') return undefined;
    const samePlace = [search.query, lookup.address].some(text => same(text, destination));
    if (samePlace && lookup.seconds !== undefined) return lookup.seconds;
    // A lookup for the right time alone cannot identify the destination. A late upload must name it, unless the query did.
    const places = await app.mapPlaces(id);
    if (places?.length !== 1) return undefined;
    const [place] = places;
    return samePlace || same(place!.name, destination) || same(place!.address, destination) ? place!.travelSeconds : undefined;
  }

  async place(app: FastifyInstance, sessionId: string, eventId: string, location: string, start: Date) {
    this.placed.set(eventId, { location, arrival: start.getTime() });
    const sameArrival = (search: AppleMapsSearch) => search.arriveBy && Date.parse(search.arriveBy) === start.getTime();
    // A nearby or nearest lookup answers a question: it never becomes a drive, and its card stays.
    const routable = [...this.lookups].filter(([, { search }]) => !search.nearby && !search.nearest);
    for (const [id, lookup] of [...routable].reverse()) {
      const { search } = lookup;
      if (!sameArrival(search)) continue;
      const seconds = await this.drive(app, id, lookup, location);
      if (!seconds) continue;
      const superseded = new Set<string>();
      for (const [other, candidate] of routable) {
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
