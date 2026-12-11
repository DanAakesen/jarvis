export type CalendarEntry = {
  id: string;
  subject: string;
  start: string;
  end: string;
  allDay: boolean;
  etag?: string;
  location?: string;
  /** Set on one occurrence of a repeating event. */
  recurringEventId?: string;
  /** Repeat rules sent with a save; the calendar read does not return them. */
  recurrence?: string[];
};

let sample: CalendarEntry[] | undefined;
export function previewCalendar(): CalendarEntry[] {
  if (!sample) {
    const start = new Date();
    start.setHours(10, 0, 0, 0);
    const end = new Date(start);
    end.setMinutes(45);
    sample = [{ id:"sample-release", subject:"Release walkthrough", start:start.toISOString(), end:end.toISOString(), allDay:false, etag:'"preview"' }];
  }
  return sample;
}
export function replacePreviewCalendar(events: CalendarEntry[]) { sample = events; }
