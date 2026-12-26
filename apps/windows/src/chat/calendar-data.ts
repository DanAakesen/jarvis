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
  /** The calendar the event is in, when the read covers several; absent or "primary" is the main calendar. */
  calendarId?: string;
  /** Provider source returned by the server ("google" or "icloud"). */
  source?: string;
  /** Whether the event blocks time ("busy") or shows as free ("free"). */
  transparency?: "busy" | "free";
  /** A calendar the owner can only read: its events cannot be moved or edited. */
  readOnly?: boolean;
  /** Whether the event goes to the owner's work calendar: true when it is (or will be) copied there, false when he kept it out
   *  or it shows as free. Absent when no work calendar is set up, or the event can never be copied (not on the main
   *  calendar, a special kind of event), and absent from a server that does not know the field. */
  workMirror?: boolean;
  /** Repeat rules sent with a save; the calendar read does not return them. */
  recurrence?: string[];
  /** The scopes a repeating iCloud event can be saved with. A repeating iCloud event without them is read-only. */
  editScopes?: ("this" | "following" | "series")[];
  /** False when the event can be edited but not deleted here. */
  canDelete?: boolean;
};

let sample: CalendarEntry[] | undefined;
export function previewCalendar(): CalendarEntry[] {
  if (!sample) {
    const start = new Date();
    start.setHours(10, 0, 0, 0);
    const end = new Date(start);
    end.setMinutes(45);
    sample = [{ id:"sample-release", subject:"Release walkthrough", start:start.toISOString(), end:end.toISOString(), allDay:false, etag:'"preview"', workMirror:true }];
  }
  return sample;
}
export function replacePreviewCalendar(events: CalendarEntry[]) { sample = events; }
