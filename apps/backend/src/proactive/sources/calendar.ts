import type { SettingsStore } from '../../core/settings.js';
import type { GoogleApiClient } from '../../google/api-client.js';
import { readWorkMirrorSettings } from '../../google/calendar-mirror.js';
import type { ProactiveSource, SourceContext, SourceResult } from '../types.js';
import { readCalendarEvents } from './calendar-reader.js';
import { calendarFact, observedAtOrEpoch, sourceFailureReason, sourceSignal } from './shared.js';

export const CALENDAR_WINDOW_HOURS = 48;
export const CALENDAR_MAX_FACTS = 40;

export function createCalendarSource(google?: GoogleApiClient, settingsStore?: SettingsStore): ProactiveSource {
  return {
    id: 'calendar',
    label: 'Calendar',
    async read(context: SourceContext): Promise<SourceResult> {
      const observedAt = observedAtOrEpoch(context.now);
      if (!google) return { source: 'calendar', state: 'unavailable', reason: 'not_connected', facts: [], observedAt };
      const signal = sourceSignal(context.signal);
      try {
        const mirror = await readWorkMirrorSettings(settingsStore);
        const { events, coverageNote } = await readCalendarEvents(google, {
          from: context.now,
          to: new Date(context.now.getTime() + CALENDAR_WINDOW_HOURS * 60 * 60_000),
          signal,
          ...(mirror.guardEmails.length ? { mirrorEmail: mirror.guardEmails } : {}),
        });
        return {
          source: 'calendar',
          state: 'ok',
          reason: coverageNote ?? null,
          facts: events.slice(0, CALENDAR_MAX_FACTS)
            .map((event) => calendarFact(event, 'Calendar', observedAt)),
          observedAt,
        };
      } catch (error) {
        return {
          source: 'calendar',
          state: 'unavailable',
          reason: sourceFailureReason(error, signal),
          facts: [],
          observedAt,
        };
      }
    },
  };
}
